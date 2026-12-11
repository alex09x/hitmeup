/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The planner and the reviewer are told not to make a commit message a
// criterion: the reviewer's wanted text goes to the verdict's landing note.

import { expect, test } from "bun:test";
import { reviewPrompt } from "../src/runner-review.ts";
import { shapePrompt } from "../src/runner-shape.ts";

test("the shape prompt keeps commit-message text out of criteria", () => {
  const p = shapePrompt("data.json", "result.json", '"builder"');
  expect(p).toContain("Do not make the text of a commit message a criterion");
  expect(p).toContain("acceptance note");
});

test("the review prompt sends commit-message text to the landing note", () => {
  const p = reviewPrompt({ ticket: { name: "demo#1" } }, "verdict.json", "abc123", ["c1"], "");
  expect(p).toContain("do not return a Ticket and do not mark a criterion not_met only because");
  expect(p).toContain("commit message");
  expect(p).toContain('"landing_note"');
  expect(p).toContain("The Queue adds that text to the commit body at landing");
});
