/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How a plan review ends: approve, return and person, an approval that cannot
// be accepted, and the repeat of an end.

import { expect, test } from "bun:test";
import { workRequest, workTickets } from "../src/project/work.ts";
import { workPlanReview, workPlanReviewPending } from "../src/project/work-plan-review.ts";
import {
  type PlanReviewEnd,
  workPlanCall,
  workPlanReviewEnd,
} from "../src/project/work-plan-review-end.ts";
import { workShape } from "../src/project/work-shape.ts";
import type { World } from "./resubmit-support.ts";
import {
  by,
  claim,
  draft,
  journal,
  longSessions,
  QUESTION,
  redraft,
  refusal,
  reply,
  review,
  type Who,
  world,
} from "./work-plan-review-support.ts";

test("approve makes the Tickets (the first Ready), builds the Request and journals the reviewer and its reason", () => {
  const { w, planner, reviewer } = world();
  draft(w, "RA", planner);
  const out = JSON.parse(
    review(w, "RA", "P1", reviewer, {
      kind: "approve",
      why: "Every point of the Request is covered.",
    }),
  );
  expect(out).toMatchObject({ request_state: "building", verdict: "approve", waits: null });

  const r = workRequest(w.db, "RA");
  expect([r?.state, r?.accepted_spec_rev, r?.next_ticket]).toEqual(["building", 1, 3]);
  expect(workTickets(w.db, "RA").map((t) => [t.n, t.title, t.state])).toEqual([
    [1, "Write the page", "ready"],
    [2, "Add the style", "backlog"],
  ]);
  expect(workShape(w.db, "RA")?.status).toBe("accepted");
  expect(workPlanReview(w.db, "P1")).toMatchObject({ state: "done", verdict: "approve" });

  // The entry names the reviewer agent and holds its reason.
  const [entry, ...rest] = journal(w, "RA", "plan_approved");
  expect(rest).toEqual([]);
  expect(entry?.actor_id).toBe("REV");
  expect(entry?.note).toContain("rev");
  expect(entry?.note).toContain("Every point of the Request is covered.");
  expect(entry?.to_state).toBe("building");
  expect(workPlanReviewPending(w.db)).toEqual([]);
});

test("return sends the draft back as ready with the remarks as feedback, apart from the person's returns", () => {
  const { w, planner, reviewer } = world();
  draft(w, "RA", planner);
  const out = JSON.parse(
    review(w, "RA", "P1", reviewer, { kind: "return", remarks: "The style Ticket has no check." }),
  );
  expect(out).toMatchObject({ request_state: "shaping", verdict: "return", waits: null });
  expect(workShape(w.db, "RA")).toMatchObject({
    status: "ready",
    feedback: "The style Ticket has no check.",
    returns: 0,
  });
  expect(workRequest(w.db, "RA")?.state).toBe("shaping");
  expect(workTickets(w.db, "RA")).toEqual([]);
  const [entry] = journal(w, "RA", "plan_review_return");
  expect(entry?.actor_id).toBe("REV");
  expect(entry?.note).toContain("The style Ticket has no check.");
  // One return of three: no limit entry yet.
  expect(journal(w, "RA", "plan_review_person")).toEqual([]);
});

test("person keeps the Request in Shaping with the question stored and a journal entry", () => {
  const { w, planner, reviewer } = world();
  draft(w, "RA", planner);
  const out = JSON.parse(review(w, "RA", "P1", reviewer, { kind: "person", question: QUESTION }));
  expect(out).toMatchObject({ request_state: "shaping", verdict: "person", waits: "person" });
  expect(workRequest(w.db, "RA")?.state).toBe("shaping");
  expect(workShape(w.db, "RA")?.status).toBe("draft");
  expect(workTickets(w.db, "RA")).toEqual([]);
  expect(JSON.parse(workPlanReview(w.db, "P1")?.question ?? "null")).toEqual(QUESTION);
  expect(workPlanCall(w.db, "RA")).toMatchObject({
    review_id: "P1",
    agent_id: "REV",
    question: QUESTION,
  });
  const [entry] = journal(w, "RA", "plan_person_call");
  expect(entry?.note).toContain(QUESTION.text);
  // Not offered to a reviewer again while a person has the question.
  expect(workPlanReviewPending(w.db)).toEqual([]);
});

test("a person question with one option or a missing reason fails the review instead", () => {
  const { w, planner, reviewer } = world();
  draft(w, "RA", planner);
  const out = JSON.parse(
    review(w, "RA", "P1", reviewer, {
      kind: "person",
      question: { ...QUESTION, options: ["Only"] },
    }),
  );
  expect(out.verdict).toBeNull();
  expect(workPlanReview(w.db, "P1")?.state).toBe("failed");
  expect(workPlanCall(w.db, "RA")).toBeNull();
  // A failed review leaves the draft waiting for another one.
  expect(workPlanReviewPending(w.db).map((r) => r.id)).toEqual(["RA"]);
});

test("an approval that cannot be accepted now leaves the draft for a person with the reason", () => {
  const { w, planner, reviewer } = world();
  draft(w, "RA", planner);
  // The repository moved on after the plan was drafted.
  w.sql((c) => c.run("UPDATE work_repos SET base='trunk'"));
  const out = JSON.parse(
    review(w, "RA", "P1", reviewer, { kind: "approve", why: "Looks complete." }),
  );
  expect(out).toMatchObject({ request_state: "shaping", verdict: "approve", waits: "person" });
  expect(workRequest(w.db, "RA")?.state).toBe("shaping");
  expect(workShape(w.db, "RA")?.status).toBe("draft");
  expect(workTickets(w.db, "RA")).toEqual([]);
  expect(journal(w, "RA", "plan_approved")).toEqual([]);
  const [entry] = journal(w, "RA", "plan_review_person");
  expect(entry?.note).toContain("repository or approved profiles changed");
  expect(workPlanReviewPending(w.db)).toEqual([]);
});

test("a repeated end returns the saved outcome; another digest, another key or a wrong fence is refused", () => {
  const { w, planner, reviewer } = world();
  draft(w, "RA", planner);
  const fence = claim(w, "RA", "P1", reviewer);
  const end: PlanReviewEnd = { kind: "approve", why: "Complete." };
  const first = workPlanReviewEnd(
    w.db,
    "P1",
    fence,
    by("REV"),
    reply(w, "RA", reviewer, "k1"),
    end,
  );

  expect(workPlanReviewEnd(w.db, "P1", fence, by("REV"), reply(w, "RA", reviewer, "k1"), end)).toBe(
    first,
  );
  expect(workTickets(w.db, "RA")).toHaveLength(2);
  expect(journal(w, "RA", "plan_approved")).toHaveLength(1);

  expect(
    refusal(() =>
      workPlanReviewEnd(w.db, "P1", fence, by("REV"), reply(w, "RA", reviewer, "k1", "other"), end),
    ),
  ).toBe("idempotency_key_reused");
  expect(
    refusal(() =>
      workPlanReviewEnd(w.db, "P1", fence, by("REV"), reply(w, "RA", reviewer, "k2"), end),
    ),
  ).toBe("run_gone");
  expect(
    refusal(() =>
      workPlanReviewEnd(w.db, "P1", fence + 1, by("REV"), reply(w, "RA", reviewer, "k1"), end),
    ),
  ).toBe("run_gone");
  expect(workTickets(w.db, "RA")).toHaveLength(2);
});

test("only the holder of a live review may end it", () => {
  const { w, planner, reviewer } = world();
  const other = w.who("REV2", "reviewer", "claude", 6);
  draft(w, "RA", planner);
  const fence = claim(w, "RA", "P1", reviewer);
  const end: PlanReviewEnd = { kind: "approve", why: "Complete." };
  expect(
    refusal(() =>
      workPlanReviewEnd(w.db, "P1", fence, by("REV2"), reply(w, "RA", other, "k1"), end),
    ),
  ).toBe("run_gone");
  // A review whose lease lapsed cannot end either.
  longSessions(w);
  w.db.clock = () => 100_000_000;
  expect(
    refusal(() =>
      workPlanReviewEnd(w.db, "P1", fence, by("REV"), reply(w, "RA", reviewer, "k2"), end),
    ),
  ).toBe("run_gone");
  expect(workRequest(w.db, "RA")?.state).toBe("shaping");
  expect(workTickets(w.db, "RA")).toEqual([]);
});

const NOTE = { ticket: 2, note: "Split the criterion in two." };

test("an approve with a note on an entry outside the plan is rejected; the plan stays in review", () => {
  const { w, planner, reviewer } = world();
  draft(w, "RA", planner);
  const before = JSON.stringify(workShape(w.db, "RA")?.plan);
  const out = JSON.parse(
    review(w, "RA", "P1", reviewer, {
      kind: "approve",
      why: "Complete.",
      notes: [{ ticket: 3, note: "Late." }],
    }),
  );
  expect(out.verdict).toBeNull();
  expect(out.why).toContain("entry 3");
  expect(workPlanReview(w.db, "P1")?.state).toBe("failed");
  expect(workRequest(w.db, "RA")?.state).toBe("shaping");
  expect(workShape(w.db, "RA")?.status).toBe("draft");
  expect(workPlanReviewPending(w.db).map((r) => r.id)).toEqual(["RA"]);
  expect(workTickets(w.db, "RA")).toEqual([]);
  expect(JSON.stringify(workShape(w.db, "RA")?.plan)).toBe(before);
  expect(journal(w, "RA", "plan_approved")).toEqual([]);
});

test("a plan returned in round 1 and approved in round 2 with a note builds, and the note is in the Ticket text", () => {
  const { w, planner, reviewer } = world();
  draft(w, "RA", planner);
  review(w, "RA", "P1", reviewer, { kind: "return", remarks: "Cover the style." });
  redraft(w, "RA");
  const out = JSON.parse(
    review(w, "RA", "P2", reviewer, { kind: "approve", why: "Fixed.", notes: [NOTE] }),
  );
  expect(out).toMatchObject({ request_state: "building", verdict: "approve" });
  expect(workRequest(w.db, "RA")?.state).toBe("building");
  const [one, two] = workTickets(w.db, "RA");
  expect(one?.text).toBe("One page.");
  expect(two?.text).toContain("A sheet.");
  expect(two?.text).toContain("Split the criterion in two.");
  expect(journal(w, "RA", "plan_approved")[0]?.note).toContain("Split the criterion in two.");
});

const PLAN3 = JSON.stringify([
  { title: "A", text: "One.", criteria: ["a"], profile: "web", blocked_by: [] },
  { title: "B", text: "Two.", criteria: ["b"], profile: "web", blocked_by: [1] },
  { title: "C", text: "Three.", criteria: ["c"], profile: "web", blocked_by: [1, 2] },
]);

function draft3(w: World, planner: Who) {
  draft(w, "RA", planner);
  w.sql((c) => c.query("UPDATE work_shapes SET plan=?1 WHERE request_id='RA'").run(PLAN3));
}

test("an approve with an amendment builds the plan without the named blocked_by", () => {
  const { w, planner, reviewer } = world();
  draft3(w, planner);
  const out = JSON.parse(
    review(w, "RA", "P1", reviewer, {
      kind: "approve",
      why: "Fine.",
      unblock: [{ ticket: 3, blocked_by: [2] }],
    }),
  );
  expect(out).toMatchObject({ request_state: "building", verdict: "approve" });
  expect(workRequest(w.db, "RA")?.state).toBe("building");
  const plan = JSON.parse(JSON.stringify(workShape(w.db, "RA")?.plan)) as unknown;
  const entries = (typeof plan === "string" ? JSON.parse(plan) : plan) as {
    blocked_by: number[];
  }[];
  expect(entries.map((e) => e.blocked_by)).toEqual([[], [1], [1]]);
  expect(workTickets(w.db, "RA")).toHaveLength(3);
  const note = journal(w, "RA", "plan_approved")[0]?.note;
  expect(note).toContain("Removed from Ticket 3 blocked_by: 2");
});

test("an amendment on an entry outside the plan or a dependency the entry lacks is refused", () => {
  const { w, planner, reviewer } = world();
  draft3(w, planner);
  const before = JSON.stringify(workShape(w.db, "RA")?.plan);
  const outside = JSON.parse(
    review(w, "RA", "P1", reviewer, {
      kind: "approve",
      why: "Fine.",
      unblock: [{ ticket: 4, blocked_by: [1] }],
    }),
  );
  expect(outside.verdict).toBeNull();
  expect(outside.why).toContain("entry 4");
  const lacks = JSON.parse(
    review(w, "RA", "P2", reviewer, {
      kind: "approve",
      why: "Fine.",
      unblock: [{ ticket: 2, blocked_by: [3] }],
    }),
  );
  expect(lacks.verdict).toBeNull();
  expect(lacks.why).toContain("does not wait for 3");
  expect(workPlanReview(w.db, "P1")?.state).toBe("failed");
  expect(workRequest(w.db, "RA")?.state).toBe("shaping");
  expect(workShape(w.db, "RA")?.status).toBe("draft");
  expect(workTickets(w.db, "RA")).toEqual([]);
  expect(JSON.stringify(workShape(w.db, "RA")?.plan)).toBe(before);
  expect(journal(w, "RA", "plan_approved")).toEqual([]);
});
