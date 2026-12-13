/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The ledger in the choice: the pool, chooseRun and the waits see the same closed agents.

import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, commandDigest } from "@hitmeup/proto";
import { spend, switchOff } from "../src/agent-budget.ts";
import { chooseRun } from "../src/route-catalog.ts";
import { pool } from "../src/route-pool.ts";
import { describe, limitWait } from "../src/route-wait.ts";
import { type Cached, saveCatalog } from "../src/worker-catalog.ts";
import { Policy, savePolicy } from "../src/worker-policy.ts";

const NOW = 1_800_000_000_000;
const none = () => undefined;
const plan = { run: { purpose: "plan_review" }, request: { title: "t", text: "p" } };

const api = (name = "api-a"): Agent => ({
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
  api_key: { keychain: "hitmeup-test", budget_usd: 200 },
});

const sub = (): Agent => ({
  ...api("codex"),
  command: { program: "codex-acp", args: [] },
  family: "openai",
  api_key: undefined,
});

function machine(agents: Agent[]) {
  const config = mkdtempSync(join(tmpdir(), "hmu-budget-route-"));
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
  return { config, c, trust: p.trust };
}

test("under 5 USD left the agent is out of the pool and not chosen; at 5 it is back", async () => {
  const { config, c, trust } = machine([api(), sub()]);
  spend(config, "api-a", 195.01, NOW);
  expect(pool(config, c, trust, undefined, NOW).open.map((a) => a.name)).toEqual(["codex"]);
  const ch = await chooseRun(config, c, "review", plan, none, NOW);
  expect(ch.route?.tool).toBe("codex");
  ch.release?.();
  const e = machine([api()]);
  spend(e.config, "api-a", 195.01, NOW);
  await expect(chooseRun(e.config, e.c, "review", plan, none, NOW)).rejects.toThrow(
    "under the floor of 5 USD",
  );
  const f = machine([api()]);
  spend(f.config, "api-a", 195, NOW);
  expect(pool(f.config, f.c, f.trust, undefined, NOW).open.map((a) => a.name)).toEqual(["api-a"]);
});

test("a switched-off agent is refused by name and reason", async () => {
  const { config, c } = machine([api()]);
  switchOff(config, "api-a", "the credit is exhausted", NOW);
  await expect(chooseRun(config, c, "review", plan, none, NOW)).rejects.toThrow(
    /api-a.*the credit is exhausted/,
  );
});

test("a role whose only open agents are closed API agents waits; another open agent lifts it", () => {
  const solo = machine([api()]);
  switchOff(solo.config, "api-a", "wrong key", NOW);
  const w = limitWait(solo.config, solo.c, solo.trust, "build", NOW);
  expect(w?.agents.map((a) => a.agent)).toEqual(["api-a"]);
  expect(describe(w ?? { agents: [], resets_at: null })).toContain("wrong key");

  const both = machine([api(), sub()]);
  switchOff(both.config, "api-a", "wrong key", NOW);
  expect(limitWait(both.config, both.c, both.trust, "build", NOW)).toBeUndefined();
});
