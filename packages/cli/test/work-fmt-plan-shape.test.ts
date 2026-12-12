/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The width and the longest chain of a draft plan: in the work text and in the plan review prompt.

import { expect, test } from "bun:test";
import { planReviewPrompt } from "../src/runner-plan-review.ts";
import { shapeText } from "../src/work-fmt-parts.ts";

const entry = (blocked_by: number[]) => ({
  title: "Part",
  text: "",
  criteria: ["It works."],
  profile: "web",
  blocked_by,
});
const plan = [entry([]), entry([]), entry([1]), entry([3]), entry([])];

test("the draft plan shows how many Tickets start at once and the longest chain", () => {
  expect(shapeText({ plan })).toContain("starts at once: 3 of 5; longest chain: 3");
});

test("no draft plan shows no width line", () => {
  expect(shapeText({ plan: null })).not.toContain("starts at once");
  expect(shapeText({ plan: [] })).not.toContain("starts at once");
});

test("the plan review prompt carries the same numbers", () => {
  const h = { run: { round: 1 }, request: { text: "T", spec: "S" }, shape: { plan } };
  expect(planReviewPrompt(h, "/r/x.json")).toContain("starts at once: 3 of 5; longest chain: 3");
});

test("a long chain gets an advisory merge hint, a wide plan does not", () => {
  const out = shapeText({ plan });
  expect(out).toContain("starts at once: 3 of 5; longest chain: 3");
  expect(out).toContain("advisory only");
  const wide = [entry([]), entry([]), entry([]), entry([1]), entry([]), entry([2]), entry([])];
  const w = shapeText({ plan: wide });
  expect(w).toContain("starts at once: 5 of 7; longest chain: 2");
  expect(w).not.toContain("hint:");
});
