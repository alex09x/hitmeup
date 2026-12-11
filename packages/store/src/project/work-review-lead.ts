/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A review Run that cannot succeed again as it is (no Rust counterpart): its
// candidate's result ref is missing, or the landed change of a returned
// candidate cannot be identified in the group branch. Its failure text starts
// with LEAD_NOW (proto route.ts), as a build's unfetchable earlier result
// does: the Ticket stays in Review and waits for the lead after this one
// failure, with the reason as its note, and no other review Run is offered.

import type { Database } from "bun:sqlite";
import type { Ticket } from "./work.ts";

/** Settle a review Run that failed for `why` (the lead-now reason): what finishReview returns. */
export function leadReviewTx(
  c: Database,
  t: Ticket,
  why: string,
  now: number,
): [state: string, waits: boolean, note: string | null, verdict: string | null] {
  c.query(
    "UPDATE work_dispatch SET state='retired', ended_at=?2 WHERE ticket_id=?1 AND state IN ('open','claimed')",
  ).run(t.id, now);
  c.query(
    `UPDATE work_tickets SET state='review', waits='lead', holder=NULL,
           failed_reviews=failed_reviews+1, rev=rev+1, updated_at=?2, note=?3 WHERE id=?1`,
  ).run(t.id, now, why);
  return ["review", true, "It waits for the lead.", null];
}
