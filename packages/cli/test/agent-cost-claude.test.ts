/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The cost a Claude Code Run reports (stream-json `total_cost_usd`) goes into
// the agent's dollar ledger, also when the Run fails; and a Run of an agent
// without the API-key setting never touches the ledger.

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  apiAgent,
  CLAUDE_ARGV,
  claudeProgram,
  left,
  machine,
  runBilled,
} from "./agent-cost-support.ts";
import { program } from "./runner-limits-support.ts";

test("c1: the cost USD of the stream-json result lowers the budget exactly, and a second Run adds", async () => {
  const argv = CLAUDE_ARGV(claudeProgram({ total_cost_usd: 0.2416 }));
  const a = apiAgent("api-claude", argv);
  const { config } = machine(a);
  expect(left(config, a)).toBe(200);
  await runBilled(config, a, argv);
  expect(left(config, a)).toBeCloseTo(200 - 0.2416, 9);
  await runBilled(config, a, argv);
  expect(left(config, a)).toBeCloseTo(200 - 2 * 0.2416, 9);
});

test("c1: a Run that fails after reporting its cost is charged too", async () => {
  const line = JSON.stringify({ type: "result", subtype: "error", total_cost_usd: 0.5 });
  const p = program("claude", `cat > /dev/null\necho '${line}'\nexit 3`);
  const argv = CLAUDE_ARGV(p);
  const a = apiAgent("api-claude", argv);
  const { config } = machine(a);
  await runBilled(config, a, argv).catch(() => {});
  expect(left(config, a)).toBeCloseTo(199.5, 9);
});

test("c4: a Run of an agent without the api_key setting does not touch the ledger", async () => {
  const argv = CLAUDE_ARGV(claudeProgram({ total_cost_usd: 0.2416 }));
  const a = apiAgent("sub-claude", argv, undefined, false);
  const { config } = machine(a);
  await runBilled(config, a, argv);
  expect(existsSync(join(config, "worker", "budget.json"))).toBe(false);
  expect(left(config, a)).toBe(200);
});
