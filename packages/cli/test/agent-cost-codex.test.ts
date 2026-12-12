/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Run whose agent reports only tokens (Codex) is charged tokens times the
// model price per million tokens (the catalog's price first, then the machine
// settings' `api.prices`); with no price or no usage it is charged the
// settings' unknown-run amount as an estimate, noted on the Run.

import { expect, test } from "bun:test";
import { state } from "../src/agent-budget.ts";
import { chargeOf } from "../src/agent-cost-calc.ts";
import {
  apiAgent,
  CODEX_ARGV,
  codexProgram,
  left,
  machine,
  runBilled,
  SETTING,
} from "./agent-cost-support.ts";

const USAGE = { input_tokens: 120_000, cached_input_tokens: 0, output_tokens: 30_000 };
const PRICE = { input_usd: 1.25, output_usd: 10 };
const COST =
  (USAGE.input_tokens * PRICE.input_usd) / 1e6 + (USAGE.output_tokens * PRICE.output_usd) / 1e6;

test("c2: tokens times the catalog's price lower the budget", async () => {
  const argv = CODEX_ARGV(codexProgram(USAGE));
  const a = apiAgent("api-codex", argv, PRICE);
  const { config } = machine(a);
  const titles = await runBilled(config, a, argv);
  expect(left(config, a)).toBeCloseTo(200 - COST, 9);
  expect(state(config, a.name, SETTING, Date.now()).estimated).toBe(0);
  expect(titles.some((t) => t.includes("estimate"))).toBe(false);
});

test("c2: with the price only in api.prices the same amount is charged", async () => {
  const argv = CODEX_ARGV(codexProgram(USAGE));
  const a = apiAgent("api-codex", argv);
  const { config } = machine(a, { prices: { "api-codex-small": PRICE } });
  await runBilled(config, a, argv);
  expect(left(config, a)).toBeCloseTo(200 - COST, 9);
});

test("c3: a model with no price is charged unknown_run_usd as an estimate, noted on the Run", async () => {
  const argv = CODEX_ARGV(codexProgram(USAGE));
  const a = apiAgent("api-codex", argv);
  const { config } = machine(a, { unknown_run_usd: 3 });
  const titles = await runBilled(config, a, argv);
  expect(left(config, a)).toBeCloseTo(197, 9);
  const s = state(config, a.name, SETTING, Date.now());
  expect(s.estimated).toBeCloseTo(3, 9);
  expect(titles.some((t) => t.includes("estimate") && t.includes("3 USD"))).toBe(true);
});

test("c3: a Run that reports no usage is charged the default 2 USD as an estimate", async () => {
  const argv = CODEX_ARGV(codexProgram());
  const a = apiAgent("api-codex", argv, PRICE);
  const { config } = machine(a);
  const titles = await runBilled(config, a, argv);
  expect(left(config, a)).toBeCloseTo(198, 9);
  expect(state(config, a.name, SETTING, Date.now()).estimated).toBeCloseTo(2, 9);
  expect(titles.some((t) => t.includes("estimate"))).toBe(true);
});

test("the calculation: a reported cost wins, a price needs both sides it uses, unknown is never zero", () => {
  expect(chargeOf({ cost_usd: 0.5, input_tokens: 1e6 }, PRICE, 2)).toEqual({
    usd: 0.5,
    estimated: false,
  });
  expect(chargeOf({ input_tokens: 1e6 }, { input_usd: 3 }, 2).usd).toBe(3);
  expect(chargeOf({ input_tokens: 1e6, output_tokens: 1 }, { input_usd: 3 }, 2)).toMatchObject({
    usd: 2,
    estimated: true,
  });
  expect(chargeOf({ input_tokens: 0, output_tokens: 0 }, PRICE, 2).estimated).toBe(true);
  expect(chargeOf(undefined, undefined, 2).usd).toBe(2);
});
