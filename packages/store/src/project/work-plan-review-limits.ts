/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// When a draft plan is no longer sent to a reviewer: the reviewer's returns of
// the Request reached `plan_review_rounds`, or the reviews of this draft failed
// or expired MAX_FAILURES times. The Request then waits for a person, and its
// journal says why. Nothing is stored for the wait: it is read from the
// review rows and the setting.

import type { Database } from "bun:sqlite";
import { effectivePlanReviewRoundsTx } from "./settings.ts";
import { type By, type Request, requestTx } from "./work.ts";
import { getShape, MAX_FAILURES, record } from "./work-shape.ts";

/** The reviewer's returns that went to the planner, over the whole life of Request `id`. */
export function reviewReturns(c: Database, id: string): number {
  return (
    c
      .query<{ n: number }, [string]>(
        "SELECT count(*) AS n FROM work_plan_reviews WHERE request_id=?1 AND state='done' AND verdict='return'",
      )
      .get(id)?.n ?? 0
  );
}

/** The reviews of spec revision `spec` of Request `id` that failed or expired. */
export function lostReviews(c: Database, id: string, spec: number): number {
  return (
    c
      .query<{ n: number }, [string, number]>(
        `SELECT count(*) AS n FROM work_plan_reviews
           WHERE request_id=?1 AND spec_rev=?2 AND input='plan' AND state IN ('failed','expired')`,
      )
      .get(id, spec)?.n ?? 0
  );
}

/**
 * Why the draft (spec revision `spec`) of Request `id` is not sent to a
 * reviewer any more, or null when it may be: `limit` (the returns used up
 * the project's rounds) or `failures`.
 */
export function reviewHeld(c: Database, id: string, spec: number): "limit" | "failures" | null {
  if (reviewReturns(c, id) >= effectivePlanReviewRoundsTx(c)) return "limit";
  return lostReviews(c, id, spec) >= MAX_FAILURES ? "failures" : null;
}

/** The sentence of the journal entry that tells why a person must take the draft. */
export function heldReason(c: Database, held: "limit" | "failures"): string {
  return held === "limit"
    ? `The plan review limit was reached (${effectivePlanReviewRoundsTx(c)} returns). A person decides on the next draft.`
    : `The plan review failed or expired ${MAX_FAILURES} times. A person decides on this draft.`;
}

/** Leave the draft of Request `r` for a person: a journal entry `plan_review_person` with `note`. */
export function holdForPerson(c: Database, r: Request, by: By, note: string): void {
  record(c, r, r.state, by, "plan_review_person", note, null);
}

/**
 * Reviews of Request `id` were lost (failed or expired) just now; `before` is
 * how many of its current draft's reviews were lost before. When this took
 * them to MAX_FAILURES, the draft is left for a person, with a journal entry.
 */
export function noteLost(c: Database, id: string, before: number, by: By): void {
  const r = requestTx(c, id);
  if (r === null || r.state !== "shaping" || r.cancel_pending) return;
  if (getShape(c, id)?.status !== "draft") return;
  if (before >= MAX_FAILURES || lostReviews(c, id, r.spec_rev) < MAX_FAILURES) return;
  holdForPerson(c, r, by, heldReason(c, "failures"));
}
