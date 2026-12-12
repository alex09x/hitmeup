/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { describe, expect, test } from "bun:test";
import { AGENT_LIMITS_PATH, AgentLimitsReport } from "../src/index.ts";

// biome-ignore lint/suspicious/noExplicitAny: the fixtures are free-form JSON that the tests change in place
type Json = Record<string, any>;

const runs = (): Json => ({
  total: 3,
  by_role: { build: 2, fix: 1, review: 0 },
  by_project: { hitmeup: 3 },
});
const sub = (): Json => ({
  weekly_left: 40,
  resets_at: 1_800_000_000,
  pace_per_hour: 1.5,
  forecast_left: -12.5,
  floor: 10,
});
const key = (): Json => ({
  budget_usd: 100,
  spent_usd: 40,
  left_usd: 60,
  rate_usd_per_hour: 0.5,
  state: "working",
});
const report = (entry: Json): Json => ({ at: 1_700_000_000, agents: { claude: entry } });
const ok = (j: Json) => AgentLimitsReport.safeParse(j).success;
const message = (j: Json) => {
  const r = AgentLimitsReport.safeParse(j);
  return r.success ? "" : r.error.issues[0]?.message;
};

describe("agent limits report", () => {
  test("the path is exported", () => {
    expect(AGENT_LIMITS_PATH).toBe("/v1/agent-limits");
  });

  test("accepts a subscription-only report", () => {
    expect(ok(report({ subscription: sub(), runs_24h: runs() }))).toBe(true);
  });

  test("accepts a key_budget-only report", () => {
    expect(ok(report({ key_budget: key(), runs_24h: runs() }))).toBe(true);
    const off = { ...key(), state: "off", off_reason: "credit_ended", bonus_until: 1_800_000_000 };
    expect(ok(report({ key_budget: off, runs_24h: runs() }))).toBe(true);
  });

  test("accepts runs_24h with held", () => {
    const held = { reason: "floor", text: "Under the floor until the reset." };
    expect(ok(report({ runs_24h: runs(), held }))).toBe(true);
  });

  test("a forecast has a category or none", () => {
    expect(ok(report({ subscription: sub(), runs_24h: runs() }))).toBe(true);
    const early = { ...sub(), forecast_kind: "runs_out_early", forecast_hours: 6.5 };
    expect(ok(report({ subscription: early, runs_24h: runs() }))).toBe(true);
    const burns = { ...sub(), forecast_kind: "burns_out" };
    expect(ok(report({ subscription: burns, runs_24h: runs() }))).toBe(true);
    const lost = { ...sub(), forecast_kind: "runs_out_early" };
    expect(ok(report({ subscription: lost, runs_24h: runs() }))).toBe(false);
  });

  test("rejects negative money", () => {
    const k = { ...key(), left_usd: -1 };
    expect(ok(report({ key_budget: k, runs_24h: runs() }))).toBe(false);
    expect(message(report({ key_budget: k, runs_24h: runs() }))).toContain("money");
  });

  test("rejects a percent above 100", () => {
    expect(ok(report({ subscription: { ...sub(), weekly_left: 101 }, runs_24h: runs() }))).toBe(
      false,
    );
    expect(ok(report({ subscription: { ...sub(), floor: 100.5 }, runs_24h: runs() }))).toBe(false);
  });

  test("rejects an off state without a reason, and a reason without it", () => {
    const off = { ...key(), state: "off" };
    expect(ok(report({ key_budget: off, runs_24h: runs() }))).toBe(false);
    const on = { ...key(), off_reason: "bad_key" };
    expect(ok(report({ key_budget: on, runs_24h: runs() }))).toBe(false);
  });

  test("rejects oversized maps", () => {
    const agents: Json = {};
    for (let i = 0; i < 33; i++) agents[`a${i}`] = { runs_24h: runs() };
    expect(ok({ at: 1, agents })).toBe(false);
    const by_project: Json = {};
    for (let i = 0; i < 257; i++) by_project[`p${i}`] = 1;
    expect(ok(report({ runs_24h: { ...runs(), by_project } }))).toBe(false);
    const long = { ...runs(), by_project: { ["x".repeat(65)]: 1 } };
    expect(ok(report({ runs_24h: long }))).toBe(false);
  });

  test("names like __proto__ are own keys", () => {
    const j = JSON.parse(
      '{"at":1,"agents":{"__proto__":{"runs_24h":{"total":1,"by_role":{"build":1,"fix":0,"review":0},"by_project":{"__proto__":1}}}}}',
    );
    const r = AgentLimitsReport.parse(j);
    expect(Object.keys(r.agents)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(r.agents)).toBe(null);
    expect(Object.keys(r.agents.__proto__?.runs_24h.by_project ?? {})).toEqual(["__proto__"]);
  });

  test("rejects a bad name and unknown fields", () => {
    expect(ok({ at: 1, agents: { "a/b": { runs_24h: runs() } } })).toBe(false);
    expect(ok(report({ runs_24h: runs(), extra: 1 }))).toBe(false);
  });
});
