/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The budget ledger: spend, rate, floor, off record and the re-enable rule.

import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent } from "@hitmeup/proto";
import {
  chargeOnce,
  closed,
  FLOOR_USD,
  noteCatalog,
  spend,
  state,
  switchOff,
} from "../src/agent-budget.ts";
import type { Cached } from "../src/worker-catalog.ts";
import { stateDir } from "../src/worker-state.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const setting = { keychain: "hitmeup-test", budget_usd: 200 };

const agent = (name = "api-a", enabled = true): Agent => ({
  name,
  command: { program: "claude-agent-acp", args: [] },
  protocol: "acp",
  family: "anthropic",
  description: "api agent",
  enabled,
  position: 0,
  models: [{ id: "m", enabled: true, description: "", aliases: [], gone: false }],
  efforts: [],
  api_key: setting,
});

const cached = (...agents: Agent[]): Cached => ({
  rev: 1,
  catalog: { agents, concurrency: { total: 4, per_agent: {} }, effort_descriptions: {} },
  awaiting: [],
  revs: {},
  unconnected: {},
});

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-budget-"));

test("spending adds up per agent, keeps the estimate apart and survives a reload", () => {
  const d = tmp();
  spend(d, "a", 1.5, NOW);
  spend(d, "a", 2, NOW, true);
  spend(d, "b", 7, NOW);
  const s = state(d, "a", setting, NOW);
  expect([s.spent, s.estimated, s.left]).toEqual([3.5, 2, 196.5]);
  expect(state(d, "b", setting, NOW).spent).toBe(7);
  expect(state(d, "a", setting, NOW).expires_at).toBeNull();
  expect(state(d, "none", setting, NOW).spent).toBe(0);
});

test("a negative or non-finite amount is refused and changes nothing", () => {
  const d = tmp();
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() => spend(d, "a", bad, NOW)).toThrow("dollars");
  }
  expect(state(d, "a", setting, NOW).spent).toBe(0);
});

test("the rate is USD per hour over the pace window", () => {
  const d = tmp();
  spend(d, "a", 6, NOW - 2 * HOUR);
  spend(d, "a", 6, NOW - 100 * HOUR);
  // The default window is 6 hours: only the first spend is in it.
  expect(state(d, "a", setting, NOW).rate).toBeCloseTo(1, 6);
});

test("an agent without the setting is never closed; the floor is 5 USD", () => {
  const d = tmp();
  const plain = { ...agent(), api_key: undefined };
  switchOff(d, "api-a", "x", NOW);
  expect(closed(d, plain, NOW)).toBeUndefined();
  const e = tmp();
  spend(e, "api-a", 195.01, NOW);
  expect(closed(e, agent(), NOW)).toContain("under the floor of 5 USD");
  const f = tmp();
  spend(f, "api-a", 195, NOW);
  expect(FLOOR_USD).toBe(5);
  expect(closed(f, agent(), NOW)).toBeUndefined();
});

test("a switched-off agent is closed with a reason naming it; the record stands", () => {
  const d = tmp();
  switchOff(d, "api-a", "the credit is exhausted", NOW);
  const why = closed(d, agent(), NOW) ?? "";
  expect(why).toContain("api-a");
  expect(why).toContain("the credit is exhausted");
  expect(state(d, "api-a", setting, NOW).off?.told).toBe(false);
});

test("noteCatalog clears an off record only after disabled, then enabled", () => {
  const d = tmp();
  switchOff(d, "api-a", "wrong key", NOW);
  // Always enabled in the catalogs it saw: the record stays.
  noteCatalog(d, cached(agent("api-a", true)));
  noteCatalog(d, cached(agent("api-a", true)));
  expect(closed(d, agent(), NOW)).toBeDefined();
  // Disabled: seen, still closed.
  noteCatalog(d, cached(agent("api-a", false)));
  expect(state(d, "api-a", setting, NOW).off?.seen).toBe(true);
  expect(closed(d, agent(), NOW)).toBeDefined();
  // Enabled again: cleared.
  noteCatalog(d, cached(agent("api-a", true)));
  expect(closed(d, agent(), NOW)).toBeUndefined();
  expect(state(d, "api-a", setting, NOW).off).toBeNull();
});

test("an invocation is charged once however many charges came after it", () => {
  const d = tmp();
  expect(chargeOnce(d, "api-a", "R1:1", 1, NOW, false)).toBe(true);
  // Far more later charges than any bound a ledger could keep.
  const dir = stateDir(d);
  const file = join(dir, "budget.json");
  const ledger = JSON.parse(readFileSync(file, "utf8"));
  for (let i = 0; i < 25_000; i++) ledger.agents["api-a"].charged.push(`R${i + 2}:1`);
  writeFileSync(file, JSON.stringify(ledger));
  expect(chargeOnce(d, "api-a", "R1:1", 1, NOW, false)).toBe(false);
  expect(chargeOnce(d, "api-a", "new-1:1", 1, NOW, false)).toBe(true);
  expect(chargeOnce(d, "api-a", "new-2:1", 1, NOW, false)).toBe(true);
  expect(chargeOnce(d, "api-a", "R1:1", 1, NOW, false)).toBe(false);
  expect(chargeOnce(d, "api-a", "new-2:1", 1, NOW, false)).toBe(false);
  expect(state(d, "api-a", setting, NOW).spent).toBe(3);
});

test("budget.json holds no key", () => {
  const d = tmp();
  spend(d, "api-a", 1, NOW);
  switchOff(d, "api-a", "wrong key", NOW);
  const text = readFileSync(join(stateDir(d), "budget.json"), "utf8");
  expect(text).not.toContain("sk-");
  expect(text).not.toContain(setting.keychain);
  expect(Object.keys(JSON.parse(text).agents["api-a"]).sort()).toEqual([
    "charged",
    "estimated",
    "off",
    "samples",
    "spent",
  ]);
});
