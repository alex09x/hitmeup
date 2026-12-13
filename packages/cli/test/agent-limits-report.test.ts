/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The limits report of a machine's agents, built from a config dir: the
// stored week, its pace and forecast in percent, the Runs of 24 hours by role
// and by project, and `held` exactly when the choice refuses the agent.

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, AgentLimitsReport, commandDigest } from "@hitmeup/proto";
import { spend, state, switchOff } from "../src/agent-budget.ts";
import { CREDIT_REASON, KEY_REASON } from "../src/agent-credit.ts";
import { BURNS_OUT_POINTS, buildLimitsReport, subscription } from "../src/agent-limits-report.ts";
import { RefusedError } from "../src/route.ts";
import { catalogBlocked, chooseRun } from "../src/route-catalog.ts";
import { save } from "../src/route-quota.ts";
import { record } from "../src/route-runs.ts";
import { type Cached, saveCatalog } from "../src/worker-catalog.ts";
import { Policy, savePolicy } from "../src/worker-policy.ts";

const H = 3600 * 1000;
const NOW = Date.parse("2026-12-10T12:00:00Z");
const RESET = NOW / 1000 + 48 * 3600;
const none = () => undefined;

const agent = (name: string, family: string, position: number, more: Partial<Agent> = {}) =>
  ({
    name,
    command: { program: name === "claude" ? "claude-agent-acp" : "codex-acp", args: [] },
    protocol: "acp",
    family,
    description: `${name} agent`,
    enabled: true,
    position,
    models: [{ id: `${name}-small`, enabled: true, description: "", aliases: [], gone: false }],
    efforts: ["medium"],
    fallback_model: `${name}-small`,
    ...more,
  }) as Agent;

function machine(agents: Agent[]) {
  const config = mkdtempSync(join(tmpdir(), "hmu-agent-limits-"));
  const c: Cached = {
    rev: 1,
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

const claude = agent("claude", "anthropic", 0, { weekly_threshold: 0.2 });
const codex = agent("codex", "openai", 1);
const week = (config: string, tool: string, left: number, at: number, resets = RESET) =>
  save(config, tool, { weekly_left: left, resets_at: resets, at });

describe("c1: the report from a config dir", () => {
  test("reports API key budget, spend, expiry and refusals", () => {
    const key = { keychain: "test", budget_usd: 100, expires_at: RESET };
    const api = agent("api", "anthropic", 0, { api_key: key });
    const { config, c } = machine([api, claude]);
    spend(config, "api", 20, NOW - H);
    const b = state(config, "api", key, NOW);
    expect(buildLimitsReport(config, c, NOW).agents.api?.key_budget).toEqual({
      budget_usd: 100,
      spent_usd: 20,
      left_usd: 80,
      rate_usd_per_hour: 20 / 6,
      bonus_until: RESET,
      state: "working",
    });
    expect(buildLimitsReport(config, c, NOW).agents.claude?.key_budget).toBeUndefined();
    switchOff(config, "api", CREDIT_REASON, NOW);
    let entry = buildLimitsReport(config, c, NOW).agents.api;
    expect(entry?.key_budget?.off_reason).toBe("credit_ended");
    expect(entry?.key_budget?.state).toBe("off");
    expect(entry?.held?.reason).toBe("budget");
    const other = machine([api]);
    switchOff(other.config, "api", KEY_REASON, NOW);
    entry = buildLimitsReport(other.config, other.c, NOW).agents.api;
    expect(entry?.key_budget?.off_reason).toBe("bad_key");
    expect(entry?.key_budget?.state).toBe("off");
    expect(entry?.held?.reason).toBe("bad_key");
  });
  test("weekly_left, resets_at, pace, forecast and floor in percent; Runs by role and project", async () => {
    const { config, c } = machine([claude, codex]);
    week(config, "claude", 0.62, NOW - 4 * H);
    week(config, "claude", 0.6, NOW);
    record(config, {
      tool: "claude",
      role: "build",
      at: NOW - 3 * H,
      agent: "claude",
      project: "shop",
    });
    record(config, {
      tool: "claude",
      role: "fix",
      at: NOW - 2 * H,
      agent: "claude",
      project: "site",
    });
    record(config, {
      tool: "claude",
      role: "review",
      at: NOW - H,
      agent: "claude",
      project: "shop",
    });
    record(config, { tool: "codex", role: "build", at: NOW - H, agent: "codex", project: "shop" });
    // An older record without an agent counts for nobody; one older than a day for none.
    record(config, { tool: "claude", role: "build", at: NOW - H });
    record(config, { tool: "claude", role: "build", at: NOW - 30 * H, agent: "claude" });
    const r = buildLimitsReport(config, c, NOW);
    expect(r.at).toBe(NOW / 1000);
    expect(r.agents.claude?.subscription).toEqual({
      weekly_left: 60,
      resets_at: RESET,
      pace_per_hour: 0.5,
      forecast_left: 36,
      floor: 20,
    });
    expect(r.agents.claude?.runs_24h).toEqual({
      total: 3,
      by_role: { build: 1, fix: 1, review: 1 },
      by_project: { shop: 2, site: 1 },
    });
    expect(r.agents.codex?.runs_24h).toEqual({
      total: 1,
      by_role: { build: 1, fix: 0, review: 0 },
      by_project: { shop: 1 },
    });
    // No stored week: no subscription block; the default floor otherwise.
    expect(r.agents.codex?.subscription).toBeUndefined();
    expect(AgentLimitsReport.safeParse(r).success).toBe(true);
  });

  test("agent and project names such as __proto__ and constructor are keys like any other", () => {
    const odd = agent("__proto__", "openai", 0);
    const { config, c } = machine([odd]);
    const run = { tool: "codex", role: "build", at: NOW - H, agent: "__proto__" };
    record(config, { ...run, project: "constructor" });
    record(config, { ...run, project: "__proto__" });
    const r = buildLimitsReport(config, c, NOW);
    expect(JSON.stringify(r.agents)).toBe(
      '{"__proto__":{"runs_24h":{"total":2,"by_role":{"build":2,"fix":0,"review":0},' +
        '"by_project":{"__proto__":1,"constructor":1}}}}',
    );
  });

  test("the choice journals the catalog agent, the project and a fix as role fix", async () => {
    const { config, c } = machine([claude]);
    const now = Date.now();
    const h = { run: { purpose: "fix" }, ticket: { title: "t", text: "x" } };
    const ch = await chooseRun(config, c, "build", h, none, now, undefined, "shop");
    ch.release?.();
    const b = await chooseRun(config, c, "build", { ...h, run: { purpose: "build" } }, none, now);
    b.release?.();
    expect(buildLimitsReport(config, c, now + 1000).agents.claude?.runs_24h).toEqual({
      total: 2,
      by_role: { build: 1, fix: 1, review: 0 },
      by_project: { shop: 1 },
    });
  });
});

describe("c2: the forecast category", () => {
  test("no pace: pace 0, forecast_left is weekly_left, no category", () => {
    const { config } = machine([claude]);
    week(config, "claude", 0.7, NOW);
    expect(subscription(config, claude, NOW)).toEqual({
      weekly_left: 70,
      resets_at: RESET,
      pace_per_hour: 0,
      forecast_left: 70,
      floor: 20,
    });
    // weekly_left unchanged over the span: no pace either.
    week(config, "claude", 0.7, NOW - 4 * H);
    week(config, "claude", 0.7, NOW);
    const s = subscription(config, claude, NOW);
    expect([s?.pace_per_hour, s?.forecast_left, s?.forecast_kind]).toEqual([0, 70, undefined]);
  });

  test("the ordinary case has a forecast and no category", () => {
    const { config } = machine([claude]);
    week(config, "claude", 0.62, NOW - 4 * H);
    week(config, "claude", 0.6, NOW);
    const s = subscription(config, claude, NOW);
    expect(s?.forecast_left).toBe(36);
    expect(s?.forecast_kind).toBeUndefined();
    expect(s?.forecast_hours).toBeUndefined();
  });

  test("a negative forecast runs out early, by the hours to reset less the hours to empty", () => {
    const { config } = machine([claude]);
    // 5 points an hour from 60: empty in 12 hours, 48 before the reset.
    week(config, "claude", 0.8, NOW - 4 * H);
    week(config, "claude", 0.6, NOW);
    const s = subscription(config, claude, NOW);
    expect(s).toMatchObject({
      pace_per_hour: 5,
      forecast_left: -180,
      forecast_kind: "runs_out_early",
      forecast_hours: 36,
    });
  });

  test("between two readings the forecast stays the same: time alone makes no new report", () => {
    const { config, c } = machine([claude]);
    week(config, "claude", 0.8, NOW - 4 * H);
    week(config, "claude", 0.6, NOW);
    const at = subscription(config, claude, NOW);
    if (at === undefined) throw new Error("no subscription block");
    for (const later of [NOW + 60_000, NOW + 3 * 60_000, NOW + H]) {
      expect(subscription(config, claude, later)).toEqual(at);
      expect(buildLimitsReport(config, c, later).agents).toEqual(
        buildLimitsReport(config, c, NOW).agents,
      );
    }
    expect(at.forecast_left).toBe(-180);
    // A new reading moves it.
    week(config, "claude", 0.5, NOW + H);
    expect(subscription(config, claude, NOW + H)?.forecast_left).toBe(-232);
  });

  test(`at least ${BURNS_OUT_POINTS} points left at the reset burns out`, () => {
    const { config } = machine([claude]);
    week(config, "claude", 0.9, NOW - 4 * H);
    week(config, "claude", 0.89, NOW);
    const s = subscription(config, claude, NOW);
    expect(s?.forecast_left).toBe(77);
    expect(s?.forecast_kind).toBe("burns_out");
    expect(s?.forecast_hours).toBeUndefined();
  });
});

describe("c3, c4: held is the choice's own floor refusal", () => {
  test("an agent under its floor is held with the choice's refusal line; one over it is not", async () => {
    const now = Date.now();
    const reset = Math.floor(now / 1000) + 3600;
    const both = machine([claude, codex]);
    week(both.config, "claude", 0.1, now, reset);
    week(both.config, "codex", 0.5, now, reset);
    const r = buildLimitsReport(both.config, both.c, now);
    const held = r.agents.claude?.held;
    expect(held?.reason).toBe("floor");
    expect(held?.text).toMatch(
      /^the claude weekly limit has 10 % left until .+, under the floor of 20 %$/,
    );
    expect(r.agents.codex?.held).toBeUndefined();
    // The real choice passes the held agent by...
    const ch = await chooseRun(both.config, both.c, "build", { run: {} }, none, now);
    expect(ch.agent).toBe("codex");
    ch.release?.();
    // ...and, when it is the only one, refuses it with the same line.
    const solo = machine([claude]);
    week(solo.config, "claude", 0.1, now, reset);
    const text = buildLimitsReport(solo.config, solo.c, now).agents.claude?.held?.text;
    expect(catalogBlocked(solo.config, solo.c, now)).toBe(`${text}; no work is taken`);
    const refused = await chooseRun(solo.config, solo.c, "build", { run: {} }, none, now).catch(
      (e) => e,
    );
    expect(refused).toBeInstanceOf(RefusedError);
    expect((refused as RefusedError).refused.said).toBe(text as string);
  });

  test("an agent over its floor with a negative forecast is not held", () => {
    const { config, c } = machine([claude]);
    week(config, "claude", 0.8, NOW - 4 * H);
    week(config, "claude", 0.6, NOW);
    const r = buildLimitsReport(config, c, NOW);
    expect(r.agents.claude?.subscription?.forecast_kind).toBe("runs_out_early");
    expect(r.agents.claude?.held).toBeUndefined();
  });

  test("an API agent under a stored week of its key is neither held nor refused", () => {
    const now = Date.now();
    const reset = Math.floor(now / 1000) + 3600;
    // A subscription agent switched to API-key auth: the week stored under its key stays.
    const api = agent("claude", "anthropic", 0, {
      weekly_threshold: 0.2,
      api_key: { keychain: "hitmeup-test", budget_usd: 200 },
    });
    const { config, c } = machine([api]);
    week(config, "claude", 0.1, now, reset);
    const r = buildLimitsReport(config, c, now);
    expect(r.agents.claude?.held).toBeUndefined();
    expect(r.agents.claude?.subscription).toBeUndefined();
    // The choice exempts it the same way.
    expect(catalogBlocked(config, c, now)).toBeUndefined();
  });

  test("c8: no agent carries a key budget", () => {
    const { config, c } = machine([claude, codex]);
    week(config, "claude", 0.1, NOW);
    const r = buildLimitsReport(config, c, NOW);
    for (const e of Object.values(r.agents)) expect("key_budget" in e).toBe(false);
  });
});
