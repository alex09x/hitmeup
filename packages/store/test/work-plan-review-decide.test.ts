/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What leaves a draft for a person (the rounds limit, repeated failures) and
// what a person decides on a plan review's question.

import { expect, test } from "bun:test";
import { setProjectSetting } from "../src/project/settings.ts";
import { workRequest, workTickets } from "../src/project/work.ts";
import {
  PLAN_REVIEW_LEASE_MS,
  workPlanReview,
  workPlanReviewClaim,
  workPlanReviewExpire,
  workPlanReviewPending,
} from "../src/project/work-plan-review.ts";
import { workPlanCall, workPlanDecide } from "../src/project/work-plan-review-end.ts";
import { workShape } from "../src/project/work-shape.ts";
import { lineIn } from "./board-support.ts";
import {
  by,
  claim,
  digest,
  draft,
  journal,
  longSessions,
  QUESTION,
  redraft,
  refusal,
  rev,
  review,
  world,
} from "./work-plan-review-support.ts";

test("after plan_review_rounds returns the next draft goes to the lead, not a reviewer; at 1 after the first", () => {
  const { w, planner, reviewer } = world();
  const other = w.who("REV2", "reviewer", "claude", 6);
  setProjectSetting(w.db, "plan_review_rounds", 2, "O");
  draft(w, "RA", planner);

  review(w, "RA", "P1", reviewer, { kind: "return", remarks: "Add a check." });
  expect(journal(w, "RA", "plan_review_person")).toEqual([]);
  redraft(w, "RA");
  expect(workPlanReviewPending(w.db).map((r) => r.id)).toEqual(["RA"]);

  review(w, "RA", "P2", other, { kind: "return", remarks: "Still no check." });
  // The limit goes to the lead, not to a person.
  expect(journal(w, "RA", "plan_review_person")).toEqual([]);
  expect(journal(w, "RA", "plan_review_lead")[0]?.note).toContain("limit was reached");
  redraft(w, "RA");
  expect(workPlanReviewPending(w.db)).toEqual([]);
  expect(
    workPlanReviewClaim(w.db, "RA", rev(w, "RA"), by(reviewer.agent), {
      id: "P3",
      key: "key-P3",
      digest: digest("P3"),
      session: reviewer.session,
    }),
  ).toBeNull();
  expect(workPlanReview(w.db, "P3")).toBeNull();

  // With the setting at 1 the limit comes right after the first return.
  setProjectSetting(w.db, "plan_review_rounds", 1, "O");
  draft(w, "RB", planner);
  review(w, "RB", "Q1", reviewer, { kind: "return", remarks: "Add a check." });
  expect(journal(w, "RB", "plan_review_lead")[0]?.note).toContain("limit was reached");
  redraft(w, "RB");
  expect(workPlanReviewPending(w.db)).toEqual([]);
});

test("three failed or expired reviews leave the draft for a person with a journal entry", () => {
  const { w, planner, reviewer } = world();
  draft(w, "RA", planner);
  longSessions(w);
  let now = 10_000_000;
  w.db.clock = () => now;

  const failed = review(w, "RA", "P1", reviewer, {
    kind: "failed",
    why: "The review tool crashed.",
  });
  expect(JSON.parse(failed)).toMatchObject({ verdict: null, waits: null });
  expect(workPlanReview(w.db, "P1")).toMatchObject({ state: "failed" });
  expect(workPlanReviewPending(w.db).map((r) => r.id)).toEqual(["RA"]);

  for (const id of ["P2", "P3"]) {
    claim(w, "RA", id, reviewer);
    expect(journal(w, "RA", "plan_review_person")).toEqual([]);
    now += PLAN_REVIEW_LEASE_MS + 1;
    expect(workPlanReviewExpire(w.db, id)).toBe(true);
  }
  const [entry] = journal(w, "RA", "plan_review_person");
  expect(entry?.note).toContain("failed or expired 3 times");
  expect(workPlanReviewPending(w.db)).toEqual([]);
  expect(workRequest(w.db, "RA")?.state).toBe("shaping");
  expect(workShape(w.db, "RA")?.status).toBe("draft");
});

test("a person picks an option: the plan is approved and the journal names the person, the question and the option", () => {
  const { w, planner, reviewer } = world();
  draft(w, "RA", planner);
  review(w, "RA", "P1", reviewer, { kind: "person", question: QUESTION });
  const decide = (who: string, choice: Parameters<typeof workPlanDecide>[3]) =>
    workPlanDecide(w.db, "RA", rev(w, "RA"), choice, by(who), lineIn("P1", "LD", "x", 7), 4096);

  // An agent is refused, and so is a pick outside the options.
  expect(refusal(() => decide("REV", { kind: "pick", option: 2 }))).toBe("forbidden");
  expect(refusal(() => decide("A", { kind: "pick", option: 4 }))).toBe("work_rule");
  expect(workRequest(w.db, "RA")?.state).toBe("shaping");

  const r = decide("A", { kind: "pick", option: 2 });
  expect([r.state, r.accepted_spec_rev]).toEqual(["building", 1]);
  expect(workTickets(w.db, "RA").map((t) => t.state)).toEqual(["ready", "backlog"]);
  const [entry] = journal(w, "RA", "plan_decided");
  expect(entry?.actor_id).toBe("A");
  expect(entry?.note).toContain("alex");
  expect(entry?.note).toContain(QUESTION.text);
  expect(entry?.note).toContain("Chosen option 2: Postgres server");
  // The question is answered: nothing waits any more, and a second decision has nothing to decide.
  expect(workPlanCall(w.db, "RA")).toBeNull();
  expect(refusal(() => decide("A", { kind: "pick", option: 1 }))).toBe("work_rule");
});

test("a person may return the draft with a note instead; that counts as the person's return", () => {
  const { w, planner, reviewer } = world();
  draft(w, "RA", planner);
  const decide = (choice: Parameters<typeof workPlanDecide>[3]) =>
    workPlanDecide(w.db, "RA", rev(w, "RA"), choice, by("A"), lineIn("P1", "LD", "x", 7), 4096);
  // Nothing was asked yet.
  expect(refusal(() => decide({ kind: "pick", option: 1 }))).toBe("work_rule");
  review(w, "RA", "P1", reviewer, { kind: "person", question: QUESTION });
  const r = decide({ kind: "return", note: "Plan it with files, no server.", option: 3 });
  expect(r.state).toBe("shaping");
  expect(workShape(w.db, "RA")).toMatchObject({ status: "ready", returns: 1 });
  expect(workShape(w.db, "RA")?.feedback).toContain("Plain files");
  expect(workShape(w.db, "RA")?.feedback).toContain("Plan it with files, no server.");
  expect(journal(w, "RA", "plan_decision_return")[0]?.actor_id).toBe("A");
  expect(workTickets(w.db, "RA")).toEqual([]);
});
