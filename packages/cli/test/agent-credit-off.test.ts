/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An agent by API key whose Run fails with the API's word on an exhausted
// credit or a refused key is switched off with a plain reason (never the
// key); the next choice leaves it out. Any other failure leaves it on.

import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, commandDigest } from "@hitmeup/proto";
import { closed, state, switchOff } from "../src/agent-budget.ts";
import { CREDIT_REASON, creditFailure, KEY_REASON } from "../src/agent-credit.ts";
import { chooseRun } from "../src/route-catalog.ts";
import { parseRunnerConfig } from "../src/runner-config.ts";
import { Job } from "../src/runner-job.ts";
import { type Cached, saveCatalog } from "../src/worker-catalog.ts";
import { Policy, savePolicy } from "../src/worker-policy.ts";

const NOW = 1_800_000_000_000;
const KEY = "sk-test-0123456789-secret";
const plan = { run: { purpose: "plan_review" }, request: { title: "t", text: "p" } };
const never = new Promise<string>(() => {});

const api = (name: string): Agent => ({
  name,
  command: { program: "claude-agent-acp", args: [] },
  protocol: "acp",
  family: "anthropic",
  description: "api agent",
  enabled: true,
  position: 0,
  models: [{ id: "m", enabled: true, description: "", aliases: [], gone: false }],
  efforts: ["low", "medium", "high"],
  fallback_model: "m",
  api_key: { keychain: `hitmeup-${name}`, budget_usd: 200 },
});

function machine(agents: Agent[]) {
  const config = mkdtempSync(join(tmpdir(), "hmu-credit-off-"));
  const c: Cached = {
    rev: 3,
    catalog: { agents, concurrency: { total: 4, per_agent: {} }, effort_descriptions: {} },
    awaiting: [],
    revs: {},
    unconnected: {},
  };
  saveCatalog(config, c);
  const p = Policy.parse({});
  for (const a of agents) p.trust.agents[a.name] = commandDigest(a.command, a.name);
  savePolicy(config, p);
  return { config, c };
}

/** A Job of agent `name` whose program (a shell script) says `says` on stderr and exits 1. */
async function fails(config: string, name: string, says: string): Promise<Job> {
  const dir = mkdtempSync(join(tmpdir(), "hmu-credit-job-"));
  const script = join(dir, "agent.sh");
  writeFileSync(script, `#!/bin/sh\necho '${says}' >&2\nexit 1\n`);
  chmodSync(script, 0o755);
  const cfg = parseRunnerConfig(
    "p",
    JSON.stringify({ agent_id: "A", command: ["unused"], protocol: "plain", git_env: ["PATH"] }),
    "A",
    true,
  );
  const job = new Job({
    cfg,
    state: join(dir, "state"),
    addr: "shop/builder",
    handoff: { run: { id: "R1" }, repo: { name: "web" } },
    argv: [script],
    managed: true,
    catalog: true,
    cancel: never,
    off: (reason) => switchOff(config, name, reason, NOW),
  });
  await job.agent([script], await job.fresh("tree"), "do it", 20_000, []);
  return job;
}

test("the recogniser tells the texts of both APIs and nothing else", () => {
  for (const t of [
    "Credit balance is too low to access the Anthropic API",
    "insufficient_quota",
    "You exceeded your current quota, please check your plan",
  ])
    expect(creditFailure(t)?.kind).toBe("credit");
  for (const t of [
    "invalid x-api-key",
    '{"type":"authentication_error"}',
    `Incorrect API key provided: ${KEY}`,
  ])
    expect(creditFailure(undefined, t)?.kind).toBe("key");
  expect(creditFailure("the model refused this request", "timed out")).toBeUndefined();
  expect(creditFailure(`Incorrect API key provided: ${KEY}`)?.reason).not.toContain(KEY);
});

test("c1: a credit failure switches the agent off and the next Run goes to the other agent", async () => {
  const { config, c } = machine([api("api-a"), api("api-b")]);
  const job = await fails(config, "api-a", "Credit balance is too low");
  expect(job.switchedOff).toBe(CREDIT_REASON);
  expect(CREDIT_REASON).toContain("credit");
  const a = c.catalog.agents[0] as Agent;
  expect(closed(config, a, NOW)).toContain("credit exhausted");
  const chosen = await chooseRun(config, c, "review", plan, () => undefined, NOW);
  expect(chosen.agent).toBe("api-b");
  chosen.release?.();
});

test("c2/c3: a refused key switches off with a reason that holds no key; the off agent is not chosen", async () => {
  const { config, c } = machine([api("api-a"), api("api-b")]);
  const job = await fails(config, "api-a", `Incorrect API key provided: ${KEY}`);
  expect(job.switchedOff).toBe(KEY_REASON);
  const off = state(config, "api-a", { keychain: "hitmeup-api-a", budget_usd: 200 }, NOW).off;
  expect(off?.reason).toBe(KEY_REASON);
  expect(JSON.stringify(off)).not.toContain(KEY);
  for (let i = 0; i < 3; i++) {
    const chosen = await chooseRun(config, c, "review", plan, () => undefined, NOW);
    expect(chosen.agent).toBe("api-b");
    chosen.release?.();
  }
});

test("c4: another failure leaves the agent on", async () => {
  const { config, c } = machine([api("api-a")]);
  const job = await fails(config, "api-a", "the model refused: too long");
  expect(job.switchedOff).toBeUndefined();
  expect(closed(config, c.catalog.agents[0] as Agent, NOW)).toBeUndefined();
});
