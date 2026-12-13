/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The budgets of the API agents in the machine report, from the ledger.

import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, WorkerReport } from "@hitmeup/proto";
import { spend, switchOff } from "../src/agent-budget.ts";
import { addLimits } from "../src/route-limits.ts";
import { type Cached, saveCatalog } from "../src/worker-catalog.ts";
import { Policy } from "../src/worker-policy.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

const agent = (name: string, api: Agent["api_key"]): Agent => ({
  name,
  command: { program: "claude-agent-acp", args: [] },
  protocol: "acp",
  family: "anthropic",
  description: "an agent",
  enabled: true,
  position: 0,
  models: [{ id: "m", enabled: true, description: "", aliases: [], gone: false }],
  efforts: ["low", "medium", "high"],
  fallback_model: "m",
  api_key: api,
});

function built(agents: Agent[]) {
  const config = mkdtempSync(join(tmpdir(), "hmu-budget-report-"));
  const c: Cached = {
    rev: 3,
    catalog: { agents, concurrency: { total: 4, per_agent: {} }, effort_descriptions: {} },
    awaiting: [],
    revs: {},
    unconnected: {},
  };
  saveCatalog(config, c);
  return { config, c };
}

const report = (config: string, c: Cached) => {
  const r: Record<string, unknown> = { recipes: [], templates: [], slot: 1, active: null };
  addLimits(r, config, c, Policy.parse({}), NOW);
  return r;
};

test("an API agent has a budgets entry with left, rate and estimated from the ledger", () => {
  const { config, c } = built([
    agent("api-a", { keychain: "hitmeup-secret-service", budget_usd: 200 }),
    agent("plain", undefined),
  ]);
  spend(config, "api-a", 12, NOW - 2 * HOUR);
  spend(config, "api-a", 2, NOW - HOUR, true);
  const r = report(config, c);
  const list = r.budgets as Record<string, unknown>[];
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({
    agent: "api-a",
    budget_usd: 200,
    spent_usd: 14,
    estimated_usd: 2,
    left_usd: 186,
  });
  expect(list[0]?.spend_rate_usd_per_hour).toBeGreaterThan(0);
  expect(list[0]?.off).toBeUndefined();
  expect(list[0]?.expires_at).toBeUndefined();
  expect(WorkerReport.safeParse(r).success).toBe(true);
  // No key and no Keychain service name anywhere in the report.
  expect(JSON.stringify(r)).not.toContain("hitmeup-secret-service");
});

test("a switched-off agent carries its reason as one line; an expiry brings a forecast", () => {
  const expires = Math.floor(NOW / 1000) + 10 * 3600;
  const { config, c } = built([
    agent("api-a", { keychain: "hitmeup-x", budget_usd: 200, expires_at: expires }),
  ]);
  spend(config, "api-a", 20, NOW - HOUR);
  switchOff(config, "api-a", "the credit is\nexhausted", NOW);
  const b = (report(config, c).budgets as Record<string, unknown>[])[0];
  expect(b?.off).toBe("the credit is exhausted");
  expect(b?.expires_at).toBe(expires);
  expect(typeof b?.forecast).toBe("number");
  expect(WorkerReport.safeParse(report(config, c)).success).toBe(true);
});

test("a catalog without the setting reports no budgets; overspent left stays 0", () => {
  const plain = built([agent("plain", undefined)]);
  expect(report(plain.config, plain.c).budgets).toBeUndefined();
  const { config, c } = built([agent("api-a", { keychain: "hitmeup-x", budget_usd: 10 })]);
  spend(config, "api-a", 12, NOW);
  expect((report(config, c).budgets as { left_usd: number }[])[0]?.left_usd).toBe(0);
});
