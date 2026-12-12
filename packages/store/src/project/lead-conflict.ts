/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A candidate that resolved a conflict, whose full base diff is unavailable
// (conflictUnavailable, work-run-end.ts), cannot be checked by a review. It
// goes to the lead first, never straight to a person: a lead Run opens with
// the cause `cannot_check`. A person is asked only when the lead rounds are
// used. With no coordinator agent the Ticket waits for the lead (waits='lead')
// until one enrols; the person is not asked.

import type { Database } from "bun:sqlite";
import { handOverTx, leadRoundsMaxTx, leadRoundsTx, openRoundTx } from "./lead-core.ts";
import { leadAvailable } from "./lead-route.ts";
import { type Ticket, ticketTx } from "./work.ts";

/** The note of a Ticket whose unavailable base diff a person must check (the lead rounds are used). */
export const NEEDS_CONFLICT_REVIEW =
  "The full base diff is unavailable. A person must check the resolution.";

/** What the lead reads: why the review could not check. */
const UNAVAILABLE_DETAIL =
  "The full base diff is unavailable, so a review could not check the resolution.";

/** The note of a Ticket that waits for a coordinator agent to enrol. */
export const NO_COORDINATOR_NOTE =
  "The full base diff is unavailable. It waits for the lead until a coordinator agent enrols.";

/**
 * Ticket `t` (as it was before a change that already raised its revision by
 * one, now in Review) has an unavailable base diff of a resolved conflict:
 * open a lead round, or wait for a coordinator, or, with the rounds used, wait
 * for a person with the round summary after the unavailable-diff note.
 */
export function conflictToLeadTx(
  c: Database,
  project: string,
  t: Ticket,
  actor: string,
  now: number,
): void {
  const by = { actor, role: null, now };
  const review = { ...t, state: "review" };
  if (leadRoundsTx(c, t.id) >= leadRoundsMaxTx(c)) {
    handOverTx(c, review, by, true);
    const summary = ticketTx(c, t.id)?.note ?? "";
    c.query("UPDATE work_tickets SET note=?2 WHERE id=?1").run(
      t.id,
      `${NEEDS_CONFLICT_REVIEW} ${summary}`.trim(),
    );
    return;
  }
  if (leadAvailable(c, project, t, now)) {
    openRoundTx(c, review, "cannot_check", by, true, UNAVAILABLE_DETAIL);
    return;
  }
  c.query(
    "UPDATE work_dispatch SET state='retired', ended_at=?2 WHERE ticket_id=?1 AND state IN ('open','claimed')",
  ).run(t.id, now);
  c.query(
    "UPDATE work_tickets SET waits='lead', holder=NULL, note=?2, updated_at=?3 WHERE id=?1",
  ).run(t.id, NO_COORDINATOR_NOTE, now);
}
