/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The journal of a Request says who decided on the plan and why.

import { expect, test } from "bun:test";
import * as fmt from "../src/work-fmt.ts";

const e = (op: string, by: string, note: string, from = "shaping", to = "shaping") => ({
  rev: 4,
  op,
  by,
  from,
  to,
  note,
  at: "2026-12-06T10:00:00Z",
});

test("plan_approved, plan_review_return and plan_person_call name who and why", () => {
  const out = fmt.request({
    code: "site",
    state: "building",
    chat: "c",
    tickets: [],
    log: [
      e(
        "plan_approved",
        "reviewer-a",
        "Approved by reviewer-a (codex): All items covered.",
        "shaping",
        "building",
      ),
      e(
        "plan_review_return",
        "reviewer-a",
        "Returned by reviewer-a (round 1 of 3): Criterion 2 is not checkable.",
      ),
      e(
        "plan_person_call",
        "reviewer-a",
        "reviewer-a asks a person: Which store? Options: 1) A; 2) B. Recommended: 2. Cheaper.",
      ),
    ],
  });
  expect(out).toContain("plan approved by the reviewer (Shaping → Building), by @reviewer-a");
  expect(out).toContain("All items covered.");
  expect(out).toContain("plan returned by the reviewer, by @reviewer-a");
  expect(out).toContain("round 1 of 3");
  expect(out).toContain("Criterion 2 is not checkable.");
  expect(out).toContain("reviewer asks a person to decide, by @reviewer-a");
  expect(out).toContain("Recommended: 2. Cheaper.");
});

test("the lead's plan entries have labels: sent to the lead, approved, edited, a person call", () => {
  const out = fmt.request({
    code: "site",
    state: "building",
    chat: "c",
    tickets: [],
    log: [
      e("plan_review_lead", "reviewer-a", "The plan review limit was reached (3 returns)."),
      e("plan_lead_person_call", "lead-a", "The lead lead-a, who took the plan, asks a person."),
      e("plan_lead_approved", "lead-a", "The lead lead-a took the plan and approved it: Fine."),
      e(
        "plan_lead_edited",
        "lead-a",
        "The lead lead-a took the plan and edited it.",
        "shaping",
        "building",
      ),
    ],
  });
  expect(out).toContain("plan sent to the lead, by @reviewer-a");
  expect(out).toContain("lead asks a person to decide, by @lead-a");
  expect(out).toContain("plan approved by the lead, by @lead-a");
  expect(out).toContain("lead edited and accepted the plan (Shaping → Building), by @lead-a");
  for (const op of ["plan_lead_approved", "plan_lead_person_call", "plan_lead_edited"])
    expect(out).not.toContain(op);
});
