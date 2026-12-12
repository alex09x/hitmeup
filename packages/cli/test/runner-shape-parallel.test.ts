/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The planner prompt tells the Coordinator to plan for parallel builds.

import { expect, test } from "bun:test";
import { shapePrompt, TICKET_SIZE_RULE } from "../src/runner-shape.ts";

test("shape planning asks for parallel builds and blocked_by only for real code dependencies", () => {
  const p = shapePrompt("data.json", "result.json", '"builder"');
  expect(p).toContain("as many Tickets as possible can be built at the same time");
  expect(p).toContain("put it into its own small first Ticket");
  expect(p).toContain("independent consumers follow it");
  expect(p).toContain(
    "Set blocked_by only when a Ticket really uses code that another Ticket adds",
  );
  expect(p).toContain("merely more logical");
  expect(p).toContain("is not a reason for blocked_by");
});

test("shape planning keeps its forms and the twelve-Ticket limit", () => {
  const p = shapePrompt("data.json", "result.json", '"builder"');
  expect(p).toContain("Make at most twelve Tickets");
  expect(p).toContain('"kind":"questions"');
  expect(p).toContain('"kind":"draft"');
  expect(p).toContain("land independently in main");
});

test("shape planning says sequential parts are one Ticket", () => {
  const p = shapePrompt("data.json", "result.json", '"builder"');
  expect(p).toContain(TICKET_SIZE_RULE);
  expect(p).toContain("one complete change that one agent makes in one pass");
  expect(p).toContain("the second is blocked_by the first and nothing runs in parallel");
  expect(p).toContain("are one Ticket");
  expect(p).toContain("about 800-1000 changed lines without tests");
});
