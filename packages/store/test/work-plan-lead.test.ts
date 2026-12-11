/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead round of a plan review: the limit opens it, a coordinator claims it,
// and it ends with approve, edit or person.

import { expect, test } from "bun:test";
import { setProjectSetting } from "../src/project/settings.ts";
import { workRequest, workTickets } from "../src/project/work.ts";
import { type PlanLeadEnd, workPlanLeadEnd } from "../src/project/work-plan-lead-end.ts";
import { workPlanLeadClaim, workPlanLeadPending } from "../src/project/work-plan-lead-run.ts";
import {
  PLAN_REVIEW_LEASE_MS,
  workPlanReview,
  workPlanReviewClaim,
  workPlanReviewExpire,
  workPlanReviewPending,
} from "../src/project/work-plan-review.ts";
import { workPlanCall, workPlanDecide } from "../src/project/work-plan-review-end.ts";
import { lineIn } from "./board-support.ts";
import {
  by,
  digest,
  draft,
  journal,
  longSessions,
  QUESTION,
  redraft,
  refusal,
  reply,
  rev,
  review,
  type Who,
  world,
} from "./work-plan-review-support.ts";

/** A Request RA whose reviewer returned the plan twice (the limit is 2) and was redrafted. */
function atLimit() {
  const s = world();
  const { w, planner, reviewer } = s;
  const other = w.who("REV2", "reviewer", "claude", 6);
  setProjectSetting(w.db, "plan_review_rounds", 2, "O");
  draft(w, "RA", planner);
  review(w, "RA", "P1", reviewer, { kind: "return", remarks: "Add a check." });
  redraft(w, "RA");
  review(w, "RA", "P2", other, { kind: "return", remarks: "Still no check." });
  redraft(w, "RA");
  return s;
}

const leadId = (w: ReturnType<typeof world>["w"]): string =>
  w.sql(
    (c) =>
      c
        .query<{ id: string }, []>(
          "SELECT id FROM work_plan_reviews WHERE input='lead' ORDER BY created_at DESC, rowid DESC LIMIT 1",
        )
        .get()?.id ?? "",
  );

const takeLead = (w: ReturnType<typeof world>["w"], id: string, who: Who, key: string) =>
  workPlanLeadClaim(w.db, id, by(who.agent), {
    id: key,
    key,
    digest: digest(key),
    session: who.session,
  });

/** Claim the lead round `id` as `who` and end it as `end`; the outcome (JSON). */
function lead(
  w: ReturnType<typeof world>["w"],
  id: string,
  who: Who,
  key: string,
  end: PlanLeadEnd,
) {
  const got = takeLead(w, id, who, key);
  if (got === null) throw new Error("the lead round was not claimed");
  return workPlanLeadEnd(
    w.db,
    id,
    got.review.fence,
    by(who.agent),
    reply(w, "RA", who, `end-${key}`),
    end,
  );
}

const ONE = JSON.stringify([
  { title: "Only page", text: "", criteria: ["index.html opens"], profile: "web", blocked_by: [] },
]);

test("the limit opens a lead round, with no coordinator, and no person is asked", () => {
  const { w } = atLimit();
  const id = leadId(w);
  expect(workPlanReview(w.db, id)).toMatchObject({ input: "lead", state: "open", agent_id: null });
  expect(journal(w, "RA", "plan_review_person")).toEqual([]);
  expect(journal(w, "RA", "plan_review_lead")).toHaveLength(1);
  // Still open, listed for a coordinator, and never offered to a reviewer.
  expect(workPlanLeadPending(w.db).map((p) => p.id)).toEqual([id]);
  expect(workPlanReviewPending(w.db)).toEqual([]);
  expect(workPlanReview(w.db, id)?.state).toBe("open");
});

test("a coordinator that appears later claims the round that waited for it", () => {
  const { w } = atLimit();
  const id = leadId(w);
  const boss = w.who("LEAD", "coordinator", "codex", 7);
  const got = takeLead(w, id, boss, "L1");
  expect(got?.review).toMatchObject({ id, state: "running", agent_id: "LEAD" });
  expect(got?.request.id).toBe("RA");
  // Taken: nobody else gets it.
  const second = w.who("LEAD2", "coordinator", "claude", 8);
  expect(takeLead(w, id, second, "L2")).toBeNull();
});

test("the lead's approve accepts the plan and the Request is building", () => {
  const { w } = atLimit();
  const boss = w.who("LEAD", "coordinator", "codex", 7);
  const out = JSON.parse(
    lead(w, leadId(w), boss, "L1", { kind: "approve", why: "It covers the Request." }),
  );
  expect(out).toMatchObject({ request_state: "building", verdict: "approve", waits: null });
  expect(workRequest(w.db, "RA")?.state).toBe("building");
  expect(workTickets(w.db, "RA")).toHaveLength(2);
  const [entry] = journal(w, "RA", "plan_lead_approved");
  expect(entry?.actor_id).toBe("LEAD");
  expect(entry?.note).toContain("took the plan");
  expect(workPlanReview(w.db, leadId(w))).toMatchObject({ state: "done", verdict: "approve" });
});

test("the lead's edit replaces the spec and the tickets and accepts the plan", () => {
  const { w } = atLimit();
  const boss = w.who("LEAD", "coordinator", "codex", 7);
  lead(w, leadId(w), boss, "L1", {
    kind: "edit",
    why: "One page is enough.",
    spec: "Goal: a single page.",
    plan: ONE,
  });
  const r = workRequest(w.db, "RA");
  expect(r?.spec).toBe("Goal: a single page.");
  expect(r?.state).toBe("building");
  expect(r?.accepted_spec_rev).toBe(r?.spec_rev ?? null);
  expect(workTickets(w.db, "RA").map((t) => t.title)).toEqual(["Only page"]);
  expect(journal(w, "RA", "plan_lead_edited")[0]?.note).toContain("took the plan");
});

test("a lead's edit that is not a plan is refused and the round stays open", () => {
  const { w } = atLimit();
  const boss = w.who("LEAD", "coordinator", "codex", 7);
  const id = leadId(w);
  const bad = JSON.stringify([
    { title: "Page", text: "", criteria: [], profile: "web", blocked_by: [] },
  ]);
  expect(
    refusal(() => lead(w, id, boss, "L1", { kind: "edit", why: "x", spec: "S", plan: bad })),
  ).toBe("invalid");
  const wrongProfile = ONE.replace("web", "other");
  expect(
    refusal(() =>
      workPlanLeadEnd(
        w.db,
        id,
        workPlanReview(w.db, id)?.fence ?? 0,
        by("LEAD"),
        reply(w, "RA", boss, "e2"),
        {
          kind: "edit",
          why: "x",
          spec: "S",
          plan: wrongProfile,
        },
      ),
    ),
  ).toBe("invalid");
  expect(workPlanReview(w.db, id)?.state).toBe("running");
  expect(workRequest(w.db, "RA")?.state).toBe("shaping");
  expect(workTickets(w.db, "RA")).toEqual([]);
});

test("the lead's person decision stores the question and its options and waits through the plan call path", () => {
  const { w } = atLimit();
  const boss = w.who("LEAD", "coordinator", "codex", 7);
  const out = JSON.parse(lead(w, leadId(w), boss, "L1", { kind: "person", question: QUESTION }));
  expect(out).toMatchObject({ verdict: "person", waits: "person" });
  const stored = JSON.parse(workPlanReview(w.db, leadId(w))?.question ?? "null");
  expect(stored.text).toBe(QUESTION.text);
  expect(stored.options).toEqual(QUESTION.options);
  expect(workPlanCall(w.db, "RA")).toMatchObject({ agent_id: "LEAD", question: QUESTION });
  expect(journal(w, "RA", "plan_lead_person_call")[0]?.note).toContain("The lead");
  // A person answers it as any plan question.
  const r = workPlanDecide(
    w.db,
    "RA",
    rev(w, "RA"),
    { kind: "pick", option: 2 },
    by("A"),
    lineIn("P1", "LD", "x", 7),
    4096,
  );
  expect(r.state).toBe("building");
});

test("a lead round that expires or fails three times leaves the plan for a person", () => {
  const { w } = atLimit();
  const boss = w.who("LEAD", "coordinator", "codex", 7);
  longSessions(w);
  let now = 10_000_000;
  w.db.clock = () => now;
  const id = leadId(w);
  for (const k of ["L1", "L2"]) {
    expect(takeLead(w, id, boss, k)).not.toBeNull();
    now += PLAN_REVIEW_LEASE_MS + 1;
    expect(workPlanReviewExpire(w.db, id)).toBe(true);
    expect(workPlanReview(w.db, id)?.state).toBe("open");
    expect(journal(w, "RA", "plan_review_person")).toEqual([]);
  }
  expect(takeLead(w, id, boss, "L3")).not.toBeNull();
  now += PLAN_REVIEW_LEASE_MS + 1;
  expect(workPlanReviewExpire(w.db, id)).toBe(true);
  expect(workPlanReview(w.db, id)?.state).toBe("expired");
  expect(journal(w, "RA", "plan_review_person")[0]?.note).toContain("lead round");
  expect(workPlanLeadPending(w.db)).toEqual([]);

  // The same with a lead that says it failed.
  const s = atLimit();
  const lead2 = s.w.who("LEAD", "coordinator", "codex", 7);
  const id2 = leadId(s.w);
  for (const k of ["F1", "F2", "F3"])
    lead(s.w, id2, lead2, k, { kind: "failed", why: "It crashed." });
  expect(workPlanReview(s.w.db, id2)?.state).toBe("failed");
  expect(journal(s.w, "RA", "plan_review_person")).toHaveLength(1);
  expect(workRequest(s.w.db, "RA")?.state).toBe("shaping");
});

test("a reviewer cannot claim a lead round and a coordinator cannot claim a review", () => {
  const { w, planner, reviewer } = atLimit();
  const boss = w.who("LEAD", "coordinator", "codex", 7);
  const id = leadId(w);
  expect(refusal(() => takeLead(w, id, reviewer, "R1"))).toBe("forbidden");
  expect(workPlanReview(w.db, id)?.state).toBe("open");

  draft(w, "RB", planner);
  setProjectSetting(w.db, "plan_review_rounds", 3, "O");
  expect(
    refusal(() =>
      workPlanReviewClaim(w.db, "RB", rev(w, "RB"), by(boss.agent), {
        id: "P9",
        key: "key-P9",
        digest: digest("P9"),
        session: boss.session,
      }),
    ),
  ).toBe("forbidden");
});
