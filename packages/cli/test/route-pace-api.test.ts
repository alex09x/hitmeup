/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// API agents as providers of their family: the budget pace and its
// correction, and the diversion of same-family work from a subscription that
// is held or ahead of its pace.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, commandDigest } from "@hitmeup/proto";
import { spend, switchOff } from "../src/agent-budget.ts";
import { chooseRun } from "../src/route-catalog.ts";
import { budgetCorrection, budgetPace } from "../src/route-pace.ts";
import { corrections } from "../src/route-pace-choice.ts";
import { save as saveWeek } from "../src/route-quota.ts";
import { limitWait } from "../src/route-wait.ts";
import { type Cached, saveCatalog } from "../src/worker-catalog.ts";
import { Policy, savePolicy } from "../src/worker-policy.ts";
import { persist } from "../src/worker-state.ts";

const HOUR = 3600 * 1000;
const NOW = Date.parse("2026-12-10T12:00:00Z");
const secs = (ms: number) => Math.floor(ms / 1000);

const agent = (
  name: string,
  family: string,
  position: number,
  more: Partial<Agent> = {},
): Agent => ({
  name,
  command: { program: family === "openai" ? "codex-acp" : "claude-agent-acp", args: [] },
  protocol: "acp",
  family,
  description: `${name} agent`,
  enabled: true,
  position,
  models: [{ id: `${name}-small`, enabled: true, description: "", aliases: [], gone: false }],
  efforts: ["low", "medium", "high"],
  fallback_model: `${name}-small`,
  ...more,
});

const api = (name: string, family: string, position: number, expires_at?: number) =>
  agent(name, family, position, {
    api_key:
      expires_at === undefined
        ? { keychain: "hitmeup-t", budget_usd: 200 }
        : { keychain: "hitmeup-t", budget_usd: 200, expires_at },
  });

let answer: Record<string, number> = {};
const jev = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch() {
    const first = Object.keys(answer)[0] ?? "";
    return Response.json({
      answers: {
        model: { choice: first, confidence: 0.5, probabilities: answer },
        effort: { score: 1 },
      },
    });
  },
});
afterAll(() => jev.stop(true));

function machine(agents: Agent[]) {
  const config = mkdtempSync(join(tmpdir(), "hmu-pace-api-"));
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
  persist(
    config,
    "routing.json",
    JSON.stringify({ jev: { endpoint: `http://127.0.0.1:${jev.port}/v1` } }),
  );
  return { config, c, trust: p.trust };
}

function week(
  config: string,
  tool: string,
  was: number,
  left: number,
  before: number,
  reset: number,
) {
  const resets_at = secs(NOW + reset * HOUR);
  saveWeek(config, tool, { weekly_left: was, resets_at, at: NOW - before * HOUR });
  saveWeek(config, tool, { weekly_left: left, resets_at, at: NOW });
}

const ticket = {
  run: { purpose: "build" },
  ticket: { title: "Fix it", text: "the bug", criteria: [{ text: "it works" }] },
};
const key = (k: string) => (k === "TYPESAFE_API_KEY" ? "test-key" : undefined);
const probs = (claude: number, apiP: number, name = "api-a") => {
  answer = { "claude/claude-small": claude, [`${name}/${name}-small`]: apiP };
};
const sub = () => agent("claude", "anthropic", 0);

describe("the diversion to the family's API agent", () => {
  test("c2: ahead of its pace, the subscription loses to a less probable API agent", async () => {
    const { config, c } = machine([sub(), api("api-a", "anthropic", 1)]);
    week(config, "claude", 0.5, 0.2, 2, 100);
    probs(0.9, 0.1);
    const ch = await chooseRun(config, c, "build", ticket, key, NOW);
    expect(ch.route?.tool).toBe("api-a");
    expect(ch.route?.why).toContain("ahead of its pace");
    expect(ch.limit).toEqual({ key: "api-a", parser: undefined });
    ch.release?.();
  });

  test("c2: within its pace the subscription is chosen by probability", async () => {
    const { config, c } = machine([sub(), api("api-a", "anthropic", 1)]);
    week(config, "claude", 0.81, 0.8, 2, 5);
    probs(0.9, 0.1);
    const ch = await chooseRun(config, c, "build", ticket, key, NOW);
    expect(ch.route?.tool).toBe("claude");
    ch.release?.();
  });

  test("c3: held under the threshold, the API agent takes the Run and the role does not wait", async () => {
    const m = machine([sub(), api("api-a", "anthropic", 1)]);
    saveWeek(m.config, "claude", { weekly_left: 0.01, resets_at: secs(NOW + 50 * HOUR), at: NOW });
    probs(0.9, 0.1);
    const ch = await chooseRun(m.config, m.c, "build", ticket, key, NOW);
    expect(ch.route?.tool).toBe("api-a");
    ch.release?.();
    expect(limitWait(m.config, m.c, m.trust, "build", NOW)).toBeUndefined();
  });

  test("c3: closed by the floor or off, the existing choice stands", async () => {
    for (const close of [
      (cfg: string) => spend(cfg, "api-a", 196, NOW),
      (cfg: string) => switchOff(cfg, "api-a", "wrong key", NOW),
    ]) {
      const m = machine([sub(), api("api-a", "anthropic", 1)]);
      saveWeek(m.config, "claude", {
        weekly_left: 0.01,
        resets_at: secs(NOW + 50 * HOUR),
        at: NOW,
      });
      close(m.config);
      probs(0.9, 0.1);
      await expect(chooseRun(m.config, m.c, "build", ticket, key, NOW)).rejects.toThrow();
    }
    // Ahead of its pace with the API agent closed: the subscription still runs.
    const m = machine([sub(), api("api-a", "anthropic", 1)]);
    week(m.config, "claude", 0.5, 0.2, 2, 100);
    spend(m.config, "api-a", 196, NOW);
    probs(0.1, 0.9);
    const ch = await chooseRun(m.config, m.c, "build", ticket, key, NOW);
    expect(ch.route?.tool).toBe("claude");
    ch.release?.();
  });

  test("a second subscription of the family leaves too, though it is within its pace", async () => {
    const m = machine([
      sub(),
      agent("claude2", "anthropic", 1, { name: "claude2" }),
      api("api-a", "anthropic", 2),
    ]);
    week(m.config, "claude", 0.5, 0.2, 2, 100);
    probs(0.1, 0.1);
    answer = { "claude/claude-small": 0.5, "claude2/claude2-small": 0.9, "api-a/api-a-small": 0.1 };
    const ch = await chooseRun(m.config, m.c, "build", ticket, key, NOW);
    expect(ch.route?.tool).toBe("api-a");
    ch.release?.();
  });

  test("a lead Run is diverted too, to an API agent that its order holds", async () => {
    const m = machine([sub(), api("api-a", "anthropic", 1)]);
    week(m.config, "claude", 0.5, 0.2, 2, 100);
    probs(0.9, 0.1);
    const ch = await chooseRun(
      m.config,
      m.c,
      "build",
      { ...ticket, run: { purpose: "lead" } },
      key,
      NOW,
    );
    expect(ch.route?.tool).toBe("api-a");
    ch.release?.();
  });

  test("c3: an API agent of another family never takes the subscription's place", async () => {
    const m = machine([sub(), api("api-o", "openai", 1)]);
    week(m.config, "claude", 0.5, 0.2, 2, 100);
    probs(0.9, 0.1, "api-o");
    const ch = await chooseRun(m.config, m.c, "build", ticket, key, NOW);
    expect(ch.route?.tool).toBe("claude");
    ch.release?.();
  });
});

describe("the budget pace", () => {
  const exp = (hours: number) => secs(NOW + hours * HOUR);

  test("c4: no expires_at: no forecast, no correction", () => {
    const p = budgetPace(100, 2, null, NOW);
    expect(p.forecast).toBeUndefined();
    expect(p.hours_to_empty).toBe(50);
    expect(budgetCorrection(p, 0.3)).toBe(0);
  });

  test("c4: left that the rate cannot use before the expiry is a positive correction within the weight", () => {
    const p = budgetPace(100, 1, exp(48), NOW);
    expect(p.forecast).toBe(52);
    const c = budgetCorrection(p, 0.3);
    expect(c).toBeGreaterThan(0);
    expect(c).toBeLessThanOrEqual(0.3);
  });

  test("c4: left that runs out before the expiry is a negative correction within the weight", () => {
    const p = budgetPace(100, 10, exp(48), NOW);
    expect(p.forecast).toBe(-380);
    const c = budgetCorrection(p, 0.3);
    expect(c).toBeLessThan(0);
    expect(c).toBeGreaterThanOrEqual(-0.3);
  });

  test("an expiry in the past gives no correction", () => {
    expect(budgetCorrection(budgetPace(100, 1, exp(-1), NOW), 0.3)).toBe(0);
  });

  test("the correction raises the agent with unused bonus among the family's API agents", () => {
    const m = machine([api("api-a", "anthropic", 0, exp(48)), api("api-b", "anthropic", 1)]);
    const [a, b] = corrections(m.config, m.c.catalog.agents, NOW);
    expect(a).toBeGreaterThan(0);
    expect(b).toBe(0);
  });
});
