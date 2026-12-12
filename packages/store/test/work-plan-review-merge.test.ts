/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A plan review approve that merges plan entries: the shorter plan it builds,
// and the merges it refuses.

import { expect, test } from "bun:test";
import { type shape, TITLE_MAX } from "@hitmeup/proto";
import { workRequest, workTickets } from "../src/project/work.ts";
import { workPlanReview } from "../src/project/work-plan-review.ts";
import { mergePlan } from "../src/project/work-plan-review-merge.ts";
import { workShape } from "../src/project/work-shape.ts";
import type { World } from "./resubmit-support.ts";
import { draft, journal, review, type Who, world } from "./work-plan-review-support.ts";

// 1 and 2 run beside each other; 3 waits for 2; 4 waits for 3; 5 waits for 1 and 4.
const PLAN5 = JSON.stringify([
  { title: "A", text: "One.", criteria: ["a"], profile: "web", blocked_by: [] },
  { title: "B", text: "Two.", criteria: ["b", "shared"], profile: "web", blocked_by: [] },
  { title: "C", text: "Three.", criteria: ["c", "shared"], profile: "web", blocked_by: [2] },
  { title: "D", text: "Four.", criteria: ["d"], profile: "web", blocked_by: [3] },
  { title: "E", text: "Five.", criteria: ["e"], profile: "cli", blocked_by: [1, 4] },
]);

function draft5(w: World, planner: Who) {
  draft(w, "RA", planner);
  w.sql((c) => c.query("UPDATE work_shapes SET plan=?1 WHERE request_id='RA'").run(PLAN5));
}

type Entry = { title: string; text: string; criteria: string[]; blocked_by: number[] };

function planOf(w: World): Entry[] {
  const plan = workShape(w.db, "RA")?.plan as unknown;
  return (typeof plan === "string" ? JSON.parse(plan) : plan) as Entry[];
}

test("an approve with a merge builds the shorter plan with the joined entry and renumbered dependencies", () => {
  const { w, planner, reviewer } = world();
  draft5(w, planner);
  const out = JSON.parse(
    review(w, "RA", "P1", reviewer, {
      kind: "approve",
      why: "Fine.",
      notes: [{ ticket: 3, note: "Name the check." }],
      merge: [{ tickets: [4, 2, 3] }],
    }),
  );
  expect(out).toMatchObject({ request_state: "building", verdict: "approve" });
  const plan = planOf(w);
  expect(plan.map((e) => e.title)).toEqual(["A", "B; C; D", "E"]);
  const merged = plan[1] as Entry;
  expect(merged.text).toBe("Two.\n\nThree.\n\nReviewer note: Name the check.\n\nFour.");
  expect(merged.criteria).toEqual(["b", "shared", "c", "d"]);
  expect(plan.map((e) => e.blocked_by)).toEqual([[], [], [1, 2]]);
  expect(workTickets(w.db, "RA").map((t) => t.title)).toEqual(["A", "B; C; D", "E"]);
  const note = journal(w, "RA", "plan_approved")[0]?.note;
  expect(note).toContain("Merged Tickets 2, 3, 4 into one Ticket at the place of 2.");
  expect(note).toContain("Note for Ticket 3: Name the check.");
});

test("an unblock applies before the merge, and a merge of a later chain renumbers the entries after it", () => {
  const { w, planner, reviewer } = world();
  draft5(w, planner);
  const out = JSON.parse(
    review(w, "RA", "P1", reviewer, {
      kind: "approve",
      why: "Fine.",
      unblock: [{ ticket: 4, blocked_by: [3] }],
      merge: [{ tickets: [1, 2] }],
    }),
  );
  expect(out).toMatchObject({ request_state: "building", verdict: "approve" });
  const plan = planOf(w);
  expect(plan.map((e) => e.title)).toEqual(["A; B", "C", "D", "E"]);
  expect(plan.map((e) => e.blocked_by)).toEqual([[], [1], [], [1, 3]]);
});

test("a merge gives the joined entry the union of the waits_for of its members and leaves the others", () => {
  const entries = (JSON.parse(PLAN5) as Entry[]).map((e, i) => ({
    ...e,
    profile: "web",
    waits_for: [["site#1"], ["site#1", "api#2"], ["api#3"], undefined, ["site#9"]][i],
  })) as shape.PlanTicket[];
  // Entry 4 is stored without the field, as a draft written before it existed.
  delete (entries[3] as Partial<shape.PlanTicket>).waits_for;
  const out = mergePlan(entries, [{ tickets: [2, 3, 4] }]);
  if (typeof out === "string") throw new Error(out);
  expect(out.map((e) => e.waits_for)).toEqual([
    ["site#1"],
    ["site#1", "api#2", "api#3"],
    ["site#9"],
  ]);
});

test("a merge outside the plan, of an entry twice, of mixed profiles or into a cycle is refused and the plan stays", () => {
  const cases: [{ tickets: number[] }[], string][] = [
    [[{ tickets: [4, 6] }], "entry 6, but the plan has 5"],
    [[{ tickets: [1, 2] }, { tickets: [2, 3] }], "entry 2 twice"],
    [[{ tickets: [2, 2] }], "entry 2 twice"],
    [[{ tickets: [4, 5] }], "only entries of one profile merge"],
    // 2 and 4 merged: 3 waits for the merged entry, which waits for 3.
    [[{ tickets: [2, 4] }], "dependency cycle"],
    [[{ tickets: [3] }], "two to twelve"],
  ];
  for (const [merge, why] of cases) {
    const { w, planner, reviewer } = world();
    draft5(w, planner);
    const before = JSON.stringify(workShape(w.db, "RA")?.plan);
    const out = JSON.parse(
      review(w, "RA", "P1", reviewer, { kind: "approve", why: "Fine.", merge }),
    );
    expect(out.verdict).toBeNull();
    expect(out.why).toContain(why);
    expect(workPlanReview(w.db, "P1")?.state).toBe("failed");
    expect(workRequest(w.db, "RA")?.state).toBe("shaping");
    expect(workShape(w.db, "RA")?.status).toBe("draft");
    expect(workTickets(w.db, "RA")).toEqual([]);
    expect(JSON.stringify(workShape(w.db, "RA")?.plan)).toBe(before);
    expect(journal(w, "RA", "plan_approved")).toEqual([]);
  }
  // One fresh world per case: six of them take longer than the default 5 s.
}, 30_000);

test("a merge whose joined title is over the title limit is refused, not cut, and the plan stays", () => {
  const { w, planner, reviewer } = world();
  draft5(w, planner);
  const long = JSON.parse(PLAN5) as Entry[];
  (long[0] as Entry).title = "x".repeat(TITLE_MAX);
  w.sql((c) =>
    c.query("UPDATE work_shapes SET plan=?1 WHERE request_id='RA'").run(JSON.stringify(long)),
  );
  const before = JSON.stringify(workShape(w.db, "RA")?.plan);
  const out = JSON.parse(
    review(w, "RA", "P1", reviewer, {
      kind: "approve",
      why: "Fine.",
      merge: [{ tickets: [1, 2] }],
    }),
  );
  expect(out.verdict).toBeNull();
  expect(out.why).toContain(`over the title limit of ${TITLE_MAX}`);
  expect(workPlanReview(w.db, "P1")?.state).toBe("failed");
  expect(workTickets(w.db, "RA")).toEqual([]);
  expect(JSON.stringify(workShape(w.db, "RA")?.plan)).toBe(before);
  expect(journal(w, "RA", "plan_approved")).toEqual([]);
});
