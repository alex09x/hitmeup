/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How the Queue closes an accepted already-done candidate (work-already-done.ts).
// It holds the entry under the same claim as a landing, fetches main and
// compares it with the candidate's head:
// - confirm {head}: main is still at the candidate's head. The Ticket is Done
//   without a commit; its Request settles as after a landing.
// - main_moved {base}: main moved since the review. The Ticket goes back to
//   Review with a fresh review Run that counts against nothing, and the next
//   review checks the evidence on main again.
// An already-done entry takes no other step that moves it, and an ordinary
// entry takes neither of these: Done always names the head it was checked at.

import type { Database } from "bun:sqlite";
import { StoreError } from "../error.ts";
import type { Entry } from "./queue.ts";
import { type Applied, before, finishTicket, type Step } from "./queue-finish.ts";
import type { Ticket } from "./work.ts";
import { alreadyDone } from "./work-already-done.ts";
import { buildReady } from "./work-review.ts";
import { type Run, runTx } from "./work-runs.ts";
import { rule } from "./work-sender.ts";

/**
 * The steps an already-done entry takes; it never lands, so nothing else moves it. `release`
 * only sends a checking entry back to waiting (a batch member whose chain was cut).
 */
const OWN = new Set<Step["kind"]>(["renew", "confirm", "main_moved", "release"]);

/** Refuse step `step` on entry `q` when it is not for the kind of its candidate. */
export function stepFits(c: Database, q: Entry, step: Step): void {
  const done = alreadyDone(runTx(c, q.candidate));
  if (done && !OWN.has(step.kind))
    throw rule("An already-done candidate has no commit: the Queue confirms it or sends it back.");
  if (!done && (step.kind === "confirm" || step.kind === "main_moved"))
    throw rule("Only an already-done candidate is confirmed without a landing.");
}

/** The accepted already-done candidate of entry `q`, checked as a landing intent is. */
function accepted(c: Database, q: Entry, t: Ticket): Run {
  before(c, q, t);
  const b = runTx(c, q.candidate);
  if (b === null) throw new StoreError({ kind: "not_found" });
  if (!alreadyDone(b)) throw rule("Only an already-done candidate is confirmed without a landing.");
  return b;
}

/** Main is at the candidate's head `head`: Done, without a commit. */
export function confirmTx(c: Database, q: Entry, t: Ticket, head: string, now: number): Applied {
  const b = accepted(c, q, t);
  if (b.head_sha !== head)
    throw rule("A confirm names the candidate's own head. When main moved, send main_moved.");
  c.query("UPDATE work_queue SET phase='done',observed_sha=?2,lease_until=NULL WHERE id=?1").run(
    q.id,
    head,
  );
  finishTicket(c, t, "done", now);
  return [
    "done",
    "done",
    `Done. Main is still at ${head}, where the review checked it is already done. No commit.`,
  ];
}

/** Main moved to `base` since the review: back to Review, with a fresh review that counts against nothing. */
export function mainMovedTx(
  c: Database,
  project: string,
  q: Entry,
  t: Ticket,
  base: string,
  now: number,
): Applied {
  const b = accepted(c, q, t);
  if (b.head_sha === base) throw rule("Main is at the candidate's head: confirm it.");
  c.query("UPDATE work_queue SET phase='retired',observed_sha=?2,lease_until=NULL WHERE id=?1").run(
    q.id,
    base,
  );
  c.query(
    `UPDATE work_tickets SET state='review',waits=NULL,holder=NULL,accepted_candidate_id=NULL,
            queue_hold=0,rev=rev+1,updated_at=?2 WHERE id=?1`,
  ).run(t.id, now);
  // The same candidate: failed reviews and review returns stay as they were.
  const failed = t.failed_reviews;
  buildReady(c, project, t, b, null, now);
  c.query("UPDATE work_tickets SET failed_reviews=?2 WHERE id=?1").run(t.id, failed);
  return [
    "review",
    "retired",
    `Main moved to ${base} since the review at ${b.head_sha}. Review again on the new main head.`,
  ];
}
