/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A person moves a Ready Ticket to Review: its candidate (the current one, or
// the fix source after a return) goes back to Review as it is, when it still
// fits the Ticket's inputs and all its checks passed. The move opens a review
// of that candidate the way a green build does. The fix round is not changed.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { writeTx } from "./messages.ts";
import { atRev, type By, changedTx, logTx, type Post, type Ticket, ticketTx } from "./work.ts";
import { checksGreen } from "./work-resubmit.ts";
import { buildReady, candidateRunTx, settleBuild } from "./work-review.ts";
import { conflictUnavailable } from "./work-run-end.ts";
import type { Run } from "./work-runs.ts";
import { rule, senderTx } from "./work-sender.ts";

const NO_CANDIDATE =
  "A candidate with a green check is needed to move this Ticket to Review: it has none that fits its inputs and passed every check.";

/** The candidate `t` may go back to Review with: its own, or its fix source, fitting and green; else null. */
export function reviewCandidateTx(c: Database, t: Ticket): Run | null {
  const id = t.candidate_id ?? t.fix_source_id;
  if (id === null) return null;
  const run = candidateRunTx(c, t, id);
  // An unavailable base diff does not stop the move: buildReady sends it to the lead.
  if (run === null || !checksGreen(c, run.facts)) return null;
  return run;
}

/** Whether a Ready Ticket `t` may be moved to Review now (the ticket view's `to_review`). */
export function workCanReview(db: ProjectDb, t: Ticket): boolean {
  return t.state === "ready" && read(db, (c) => reviewCandidateTx(c, t) !== null);
}

/** Move Ready Ticket `t` to Review for person `by`, inside the caller's transaction. */
export function readyToReviewTx(
  db: ProjectDb,
  tx: Database,
  t: Ticket,
  note: string | null,
  by: By,
  post: Post,
): Ticket {
  const person =
    tx
      .query("SELECT 1 FROM principals WHERE id=?1 AND kind='human' AND removed_at IS NULL")
      .get(by.actor) !== null;
  if (!person) throw rule("Only a person moves a Ticket from Ready to Review.");
  const candidate = reviewCandidateTx(tx, t);
  if (candidate === null) throw rule(NO_CANDIDATE);
  writeTx(db, tx, post.msg, [], post.recipients, post.limits);
  // Retires the Ready intent, sets Review and resets the failed Runs; fix_round stays.
  settleBuild(tx, t, true, false, by.now);
  buildReady(tx, db.projectId, t, candidate, candidate.facts, by.now);
  // The generated note stays when the unavailable diff sent the candidate to the lead or a person.
  if (!conflictUnavailable(tx, candidate.facts)) {
    tx.query("UPDATE work_tickets SET note=?2 WHERE id=?1 AND waits IS NOT 'lead'").run(t.id, note);
  }
  logTx(
    tx,
    "ticket",
    t.id,
    t.rev + 1,
    "moved",
    by.actor,
    [t.state, "review"],
    note,
    post.msg.id,
    by.now,
  );
  changedTx(tx, "ticket", t.id, t.chat_id, "review", t.rev + 1, by.now);
  const out = ticketTx(tx, t.id);
  if (out === null) throw new StoreError({ kind: "not_found" });
  return out;
}

/** Schedule another review of the exact current candidate. */
export function workReviewAgain(
  db: ProjectDb,
  id: string,
  ifRev: number,
  by: By,
  post: Post,
): Ticket {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const t = ticketTx(tx, id);
      if (t === null) throw new StoreError({ kind: "not_found" });
      atRev(t.rev, ifRev);
      senderTx(tx, db.projectId, t.chat_id, by, t.request_seq);
      if (t.state !== "review") throw rule("Only a Ticket in Review can be reviewed again.");
      const candidate = t.candidate_id === null ? null : candidateRunTx(tx, t, t.candidate_id);
      if (candidate === null || !checksGreen(tx, candidate.facts)) throw rule(NO_CANDIDATE);
      if (
        tx
          .query(
            "SELECT 1 FROM work_dispatch WHERE ticket_id=?1 AND purpose='review' AND state IN ('open','claimed')",
          )
          .get(id) !== null ||
        tx
          .query(
            "SELECT 1 FROM work_runs WHERE ticket_id=?1 AND purpose='review' AND state='claimed'",
          )
          .get(id) !== null
      )
        throw rule("A review is already outstanding.");
      writeTx(db, tx, post.msg, [], post.recipients, post.limits);
      tx.query("UPDATE work_tickets SET rev=rev+1, updated_at=?2, holder=NULL WHERE id=?1").run(
        id,
        by.now,
      );
      buildReady(tx, db.projectId, t, candidate, candidate.facts, by.now);
      logTx(
        tx,
        "ticket",
        id,
        t.rev + 1,
        "review_again",
        by.actor,
        ["review", "review"],
        null,
        post.msg.id,
        by.now,
      );
      changedTx(tx, "ticket", id, t.chat_id, "review", t.rev + 1, by.now);
      const out = ticketTx(tx, id);
      if (out === null) throw new StoreError({ kind: "not_found" });
      return out;
    }),
  );
}
