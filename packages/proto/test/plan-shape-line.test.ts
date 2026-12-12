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
import { planShapeLine } from "../src/plan-shape.ts";

test("planShapeLine words the numbers and is null without Tickets", () => {
  expect(planShapeLine([{ blocked_by: [] }, { blocked_by: [1] }])).toBe(
    "starts at once: 1 of 2; longest chain: 2",
  );
  expect(planShapeLine([])).toBeNull();
  expect(planShapeLine(null)).toBeNull();
});
