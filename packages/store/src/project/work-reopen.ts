/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A done Ticket that is reopened (Done to Ready) begins a new cycle (no Rust
// counterpart). Every path that moves a Ticket from Done back to Ready goes
// through reopenDoneTx: its lead rounds, failed Runs, review returns and the
// marks of the old cycle (failed reviews, escalated) start from 0 again, the
// journal entry of the reopening keeps the old values, and the note holds only
// the new reason, so no tail of the old cycle (a lead summary, a missing base
// diff) is carried over. The lead's own rounds (work_lead_runs) stay as they
// are. Its Request goes back to Building when it was Done.

import type { Database } from "bun:sqlite";
import { changedTx, logTx, requestTx } from "./work.ts";
import { askStateTx } from "./work-ask-answer.ts";
import { openTx, retireTx } from "./work-dispatch.ts";

/** The counters and marks of a Ticket's cycle, as they were before a reopening. */
export interface OldCycle {
  lead_rounds: number;
  failed_runs: number;
  review_returns: number;
  failed_reviews: number;
  escalated: number;
}

/** A reopening: why (the whole new note), the journal operation, who and when. */
export interface Reopening {
  reason: string;
  op: string;
  actor: string;
  at: number;
}

/** The journal text of a reopening: the reason, then the counts of the cycle that ended. */
export const reopenBody = (reason: string, old: OldCycle): string =>
  `${reason}\nThe cycle before: lead_rounds ${old.lead_rounds}, failed_runs ${old.failed_runs}, ` +
  `review_returns ${old.review_returns}, failed_reviews ${old.failed_reviews}, escalated ${old.escalated}.`;

interface Row extends OldCycle {
  state: string;
  rev: number;
  request_id: string;
  name: string;
}

/**
 * Reopen the done Ticket `id` as a fix with a new cycle (see above). Returns
 * the old cycle, or null when the Ticket is not done (nothing changes).
 */
export function reopenDoneTx(c: Database, id: string, r: Reopening): OldCycle | null {
  const t = c
    .query<Row, [string]>(
      `SELECT t.state AS state, t.rev AS rev, t.request_id AS request_id,
              q.code || '#' || t.n AS name, t.lead_rounds AS lead_rounds,
              t.failed_runs AS failed_runs, t.review_returns AS review_returns,
              t.failed_reviews AS failed_reviews, t.escalated AS escalated
         FROM work_tickets t JOIN work_requests q ON q.id=t.request_id WHERE t.id=?1`,
    )
    .get(id);
  if (t === null || t.state !== "done") return null;
  const req = requestTx(c, t.request_id);
  if (req === null) return null;
  const old: OldCycle = {
    lead_rounds: t.lead_rounds,
    failed_runs: t.failed_runs,
    review_returns: t.review_returns,
    failed_reviews: t.failed_reviews,
    escalated: t.escalated,
  };
  const rev = t.rev + 1;
  c.query(
    `UPDATE work_tickets SET state='ready', waits=NULL, holder=NULL, rev=rev+1, updated_at=?2,
            fix_source_id=COALESCE(accepted_candidate_id, candidate_id),
            accepted_candidate_id=NULL, candidate_id=NULL, purpose='fix', note=?3,
            lead_rounds=0, failed_runs=0, review_returns=0, failed_reviews=0, escalated=0, review_cap_fix=0
      WHERE id=?1`,
  ).run(id, r.at, r.reason);
  retireTx(c, id, r.at);
  openTx(c, id, rev, "fix", r.at);
  logTx(
    c,
    "ticket",
    id,
    rev,
    r.op,
    r.actor,
    ["done", "ready"],
    reopenBody(r.reason, old),
    null,
    r.at,
  );
  changedTx(c, "ticket", id, req.chat_id, "ready", rev, r.at);
  if (req.state === "done") {
    c.query("UPDATE work_requests SET state='building', rev=rev+1, updated_at=?2 WHERE id=?1").run(
      req.id,
      r.at,
    );
    const body = `Ticket ${t.name} is sent back: ${r.reason}`;
    logTx(c, "request", req.id, req.rev + 1, r.op, r.actor, ["done", "building"], body, null, r.at);
    changedTx(c, "request", req.id, req.chat_id, "building", req.rev + 1, r.at);
    askStateTx(c, req.id, "building", r.at);
  }
  return old;
}
