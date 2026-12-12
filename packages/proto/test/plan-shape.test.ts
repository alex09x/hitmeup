/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { expect, test } from "bun:test";
import { planShape } from "../src/index.ts";

test("summarizes a dense DAG with shared dependency paths", () => {
  const tickets = Array.from({ length: 12 }, (_, index) => ({
    blocked_by: Array.from({ length: index }, (_, dependency) => dependency + 1),
  }));
  expect(planShape(tickets)).toEqual({ startsAtOnce: 1, total: 12, longestChain: 12 });
});

test("counts cyclic paths independently of earlier traversals", () => {
  const tickets = [
    { blocked_by: [2, 3] },
    { blocked_by: [1] },
    { blocked_by: [2] },
    { blocked_by: [1] },
  ];
  expect(planShape(tickets)).toEqual({ startsAtOnce: 0, total: 4, longestChain: 4 });
});

test("summarizes chains and parallel tickets", () => {
  expect(planShape([{ blocked_by: [] }, { blocked_by: [1] }, { blocked_by: [2] }])).toEqual({
    startsAtOnce: 1,
    total: 3,
    longestChain: 3,
  });
  expect(planShape([{ blocked_by: [] }, { blocked_by: [] }, { blocked_by: [] }])).toEqual({
    startsAtOnce: 3,
    total: 3,
    longestChain: 1,
  });
  expect(planShape([{ blocked_by: [] }, { blocked_by: [1] }, { blocked_by: [1] }])).toEqual({
    startsAtOnce: 1,
    total: 3,
    longestChain: 2,
  });
});

test("terminates with cycles and ignores out-of-range dependencies", () => {
  expect(planShape([{ blocked_by: [2, 99] }, { blocked_by: [1, 0] }])).toEqual({
    startsAtOnce: 0,
    total: 2,
    longestChain: 2,
  });
  expect(planShape([])).toEqual({ startsAtOnce: 0, total: 0, longestChain: 0 });
});

test("does not cache cyclic depths reached from a non-cyclic path", () => {
  expect(
    planShape([{ blocked_by: [2] }, { blocked_by: [1] }, { blocked_by: [2] }, { blocked_by: [3] }]),
  ).toEqual({ startsAtOnce: 0, total: 4, longestChain: 4 });
});
