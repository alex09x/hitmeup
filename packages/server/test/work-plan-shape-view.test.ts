/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The shaping view of a draft carries the width and the longest chain of its plan.

import { expect, test } from "bun:test";
import type { Shape } from "@hitmeup/store/src/project/work-shape.ts";
import { shapeView } from "../src/work/view.ts";

const entry = (blocked_by: number[]) => ({ title: "t", text: "x", criteria: [], blocked_by });
const shape = (status: string, plan: unknown[] | null): Shape => ({
  status,
  round: 1,
  questions: null,
  answers: null,
  plan: plan === null ? null : JSON.stringify(plan),
  feedback: null,
  why: null,
  failed: 0,
  returns: 0,
  reply: null,
});

test("a draft plan carries the Tickets that start at once and the longest chain", () => {
  const v = shapeView(shape("draft", [entry([]), entry([]), entry([1]), entry([3]), entry([])]));
  expect(v?.plan_shape).toEqual({ starts_at_once: 3, total: 5, longest_chain: 3 });
});

test("a plan that is not a draft, or no plan, carries none", () => {
  expect(shapeView(shape("accepted", [entry([])]))?.plan_shape).toBeNull();
  expect(shapeView(shape("draft", null))?.plan_shape).toBeNull();
});
