/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A project without product code runs Tickets that are actions by its rules.
// Its profile has no checks, and neither the builder nor the reviewer is
// told to run tests, format or lint for such a Ticket; a profile with checks
// is told the same as before.

import { expect, test } from "bun:test";
import { handoffPrompt } from "../src/runner-prompt.ts";
import { reviewPrompt } from "../src/runner-review.ts";

const hand = (checks: string[][]) => ({
  ticket: { name: "alpha#1", title: "Call the archive API", criteria: [] },
  request: { code: "alpha", title: "Archive", text: "Archive it." },
  run: { purpose: "build" },
  profile: { name: "bare", checks },
  candidate: { checks: [] },
});

test("the builder of a profile with no checks is not made to run tests for an action Ticket", () => {
  const p = handoffPrompt("shop/builder", hand([]), "/r/report.md");
  expect(p).toContain("No Runner check follows when you stop");
  expect(p).toContain("changes no product code, there is no test, format check or lint to run");
});

test("the builder of a profile with checks gets the Runner's checks and no such exemption", () => {
  const p = handoffPrompt("shop/builder", hand([["true"]]), "/r/report.md");
  expect(p).toContain("the Runner runs the checks named below");
  expect(p).not.toContain("changes no product code");
});

test("the reviewer of a candidate with no checks may judge an action Ticket without a test run", () => {
  const p = reviewPrompt(hand([]), "/r/verdict.json", "h".repeat(40), ["c1"], "");
  expect(p).toContain("touches no product code");
  expect(p).toContain("do not give cannot_check for a missing test runner");
  expect(p).toContain("When the change has no code to test, there is no run");
});
