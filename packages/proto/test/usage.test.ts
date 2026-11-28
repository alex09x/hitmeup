/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a Run's ACP session uses (the tests of crates/hitmeup-proto/src/usage.rs).

import { expect, test } from "bun:test";
import { usage } from "../src/index.ts";

const usd = (amount: number): usage.Cost => ({ amount, currency: "USD" });

test("values out of bounds are refused", () => {
  const ok: usage.Usage = { used: 100, size: 1000, cost: usd(0.25) };
  expect(usage.usageError(ok)).toBeUndefined();
  expect(usage.usageError({ used: 100, size: 1000 })).toBeUndefined();
  const withCost = (cost: usage.Cost) => ({ ...ok, cost });
  const money = (currency: string) => ({ amount: 1, currency });
  const bad = [
    { ...ok, used: usage.MAX_TOKENS + 1 },
    { ...ok, size: usage.MAX_TOKENS + 1 },
    withCost(usd(-0.01)),
    withCost(usd(Number.NaN)),
    withCost(usd(usage.MAX_COST + 1)),
    withCost(money("usd")),
    withCost(money("US")),
    withCost(money("USDX")),
  ];
  for (const u of bad)
    expect([JSON.stringify(u), usage.usageError(u) !== undefined]).toEqual([
      JSON.stringify(u),
      true,
    ]);
  // The schema refuses what the rules refuse, and unknown fields.
  expect(usage.Usage.safeParse(withCost(money("usd"))).success).toBe(false);
  expect(usage.Usage.safeParse({ used: 1, size: 2, extra: 1 }).success).toBe(false);
  expect(usage.Usage.safeParse({ used: -1, size: 2 }).success).toBe(false);
});

test("costs add only in one currency", () => {
  const sum = usage.plus(usd(0.1), usd(0.2));
  expect(Math.abs((sum?.amount ?? 0) - 0.3)).toBeLessThan(1e-12);
  // Costs below a millionth are not rounded away.
  const tiny = usage.plus(usd(0.000_000_4), usd(0.000_000_4));
  expect(Math.abs((tiny?.amount ?? 0) - 0.000_000_8)).toBeLessThan(1e-18);
  let many: usage.Cost = usd(0);
  for (let i = 0; i < 1000; i++) many = usage.plus(many, usd(0.000_000_3)) ?? many;
  expect(Math.abs(many.amount - 0.000_3)).toBeLessThan(1e-15);
  expect(usage.plus(usd(1), { amount: 1, currency: "EUR" })).toBeUndefined();
});

test("a report without cost has no cost field", () => {
  const u: usage.Usage = { used: 1, size: 2 };
  expect(JSON.parse(JSON.stringify(u))).toEqual({ used: 1, size: 2 });
  expect(usage.Usage.parse({ used: 1, size: 2 })).toEqual(u);
});
