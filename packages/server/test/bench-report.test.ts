/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The delivery benchmark's notice report (hitmeup-server tests/bench_report.rs):
// a notice before its 201 still counts, and a duplicate never hides a missing
// pair.

import { expect, test } from "bun:test";
import { type Arrival, join, percentiles } from "../bench/report.ts";

test("early, duplicate and missing notices are told apart", () => {
  const sent = new Map([
    ["M1", 0],
    ["M2", 0],
  ]);
  const arrivals: Arrival[] = [
    // Reader 0 gets M1 (recorded before the send map had it: joined
    // afterwards, it counts) and M1 again (a duplicate), never M2.
    { reader: 0, message: "M1", at: 5 },
    { reader: 0, message: "M1", at: 9 },
    // Reader 1 gets both.
    { reader: 1, message: "M1", at: 3 },
    { reader: 1, message: "M2", at: 4 },
    { reader: 1, message: "OTHER", at: 4 },
  ];
  const r = join(sent, arrivals, 2);
  expect(r.latencies.length).toBe(3);
  expect([r.duplicates, r.missing, r.unknown]).toEqual([1, 1, 1]);
  expect(r.latencies).toContain(5);
});

test("an all-missing phase still reports", () => {
  const sent = new Map([
    ["M1", 0],
    ["M2", 0],
  ]);
  const r = join(sent, [], 40);
  expect([r.latencies.length, r.missing, r.duplicates]).toEqual([0, 80, 0]);
  expect(percentiles(r.latencies)).toBe("no latency samples (n=0)");
  expect(percentiles([5])).toContain("(n=1)");
});
