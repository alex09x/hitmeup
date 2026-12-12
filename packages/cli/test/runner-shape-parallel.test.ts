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
import { parseResult, shapePrompt, TICKET_SIZE_RULE } from "../src/runner-shape.ts";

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

test("shape planning tells the Coordinator to put cross-Request dependencies into waits_for", () => {
  const p = shapePrompt("data.json", "result.json", '"builder"');
  expect(p).toContain("`waits_for`");
  expect(p).toContain("another Request");
  expect(p).toContain("PR #2170 must be on main");
  expect(p).toContain("not only written in the text");
  expect(p).toContain('"blocked_by":[],"waits_for":["code#2"]');
});

test("a draft with waits_for is accepted and keeps the field; one without behaves as before", () => {
  const ticket = {
    title: "T",
    text: "x",
    criteria: ["c"],
    profile: "builder",
    blocked_by: [] as number[],
  };
  const draft = (t: object) =>
    JSON.stringify({ kind: "draft", spec: "S", assumptions: [], tickets: [t] });
  const [withIt] = parseResult({}, draft({ ...ticket, waits_for: ["code#2"] }));
  expect(withIt.kind === "draft" && withIt.tickets[0]?.waits_for).toEqual(["code#2"]);
  const [without] = parseResult({}, draft(ticket));
  expect(without.kind === "draft" && without.tickets[0]?.waits_for).toEqual([]);
});
