/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Editing a Ticket (hitmeup-store project/work_tickets/edit.rs): what it
// waits for changes only in Backlog; new inputs (text, criteria, profile)
// end an acceptance and send it back to Review for a person; a Ready
// Ticket's intent names the revision it hands out.

import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { writeTx } from "./messages.ts";
import { queueEdit } from "./queue-control.ts";
import { atRev, type By, changedTx, logTx, type Post, type Ticket, ticketTx } from "./work.ts";
import { hasEndedBlocker, setBlocksTx } from "./work-blocks.ts";
import {
  editGuard,
  endEdited,
  outActive,
  outbound,
  peerProfile,
  retryPurpose,
} from "./work-delegate.ts";
import { openTx, retireTx } from "./work-dispatch.ts";
import { COUNT_RESTARTED, COUNT_RESTARTED_NOTE } from "./work-fix-rounds.ts";
import { rule, senderTx } from "./work-sender.ts";

/** What to change in a Ticket (absent: as it is). */
export interface TicketEdit {
  title?: string;
  text?: string;
  criteria?: string;
  /** null takes the profile away. */
  profile?: string | null;
  blocked_by?: readonly string[];
}

/** Change Ticket `id` (at `ifRev`) as `e` says. */
export function workEditTicket(
  db: ProjectDb,
  id: string,
  ifRev: number,
  e: TicketEdit,
  by: By,
  post: Post,
): Ticket {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const t = ticketTx(tx, id);
      if (t === null) throw new StoreError({ kind: "not_found" });
      const out = outbound(tx, t.id);
      const delegated = out !== null && outActive(out) ? out : null;
      if (delegated !== null && (delegated.state !== "returned" || t.state !== "ready")) {
        throw rule("Cancel or return the delegation before changing this Ticket.");
      }
      atRev(t.rev, ifRev);
      senderTx(tx, db.projectId, t.chat_id, by, t.request_seq);
      editGuard(tx, t);
      if (t.state === "done" || t.state === "cancelled" || t.state === "superseded") {
        throw rule(`The Ticket is ${t.state}: it does not change any more.`);
      }
      let hadEndedBlocker = false;
      if (e.blocked_by !== undefined) {
        if (t.state !== "backlog")
          throw rule("What a Ticket waits for changes only while it is in Backlog.");
        hadEndedBlocker = t.waits === "person" && hasEndedBlocker(tx, t.id);
        setBlocksTx(tx, t.id, e.blocked_by);
      }
      const newCriteria = e.criteria !== undefined && e.criteria !== t.criteria ? e.criteria : null;
      const profile = e.profile === undefined ? t.profile : e.profile;
      if (e.profile !== undefined) peerProfile(tx, t.request_id, profile);
      // What a builder works from and what an acceptance was given for: the
      // text, the criteria, the check profile.
      const inputs =
        newCriteria !== null ||
        (e.text !== undefined && e.text !== t.text) ||
        profile !== t.profile;
      if (inputs && delegated !== null) endEdited(tx, delegated, by.now);
      queueEdit(tx, t, inputs);
      if (inputs && t.state === "running") {
        throw rule(
          "The Ticket runs: what it is built from does not change under the one who holds it. Return it to Ready first.",
        );
      }
      // Changed inputs end an acceptance: back to Review, where it waits for a person.
      let state = t.state;
      let waits = t.waits;
      if (inputs && t.state === "ready" && delegated !== null) {
        waits = null;
      } else if (
        inputs &&
        (t.state === "accepted" || t.state === "review" || t.state === "queue")
      ) {
        state = "review";
        waits = "person";
      }
      if (e.blocked_by !== undefined) {
        if (hasEndedBlocker(tx, t.id)) waits = "person";
        else if (waits === "person" && hadEndedBlocker) waits = null;
      }
      writeTx(db, tx, post.msg, [], post.recipients, post.limits);
      tx.query(
        `UPDATE work_tickets SET title=?2, text=?3, criteria=?4, criteria_rev=?5, profile=?6,
                   state=?7, waits=?8, rev=rev+1, updated_at=?9,
                   candidate_id=CASE WHEN ?10 THEN NULL ELSE candidate_id END,
                   accepted_candidate_id=CASE WHEN ?10 THEN NULL ELSE accepted_candidate_id END,
                   failed_runs=CASE WHEN ?11 THEN 0 ELSE failed_runs END,
                   fix_round=CASE WHEN ?10 THEN 0 ELSE fix_round END,
                   review_returns=CASE WHEN ?10 THEN 0 ELSE review_returns END,
                   review_cap_fix=CASE WHEN ?10 THEN 0 ELSE review_cap_fix END,
                   escalated=CASE WHEN ?10 THEN 0 ELSE escalated END
                 WHERE id=?1`,
      ).run(
        t.id,
        e.title ?? t.title,
        e.text ?? t.text,
        newCriteria ?? t.criteria,
        t.criteria_rev + (newCriteria !== null ? 1 : 0),
        profile,
        state,
        waits,
        by.now,
        inputs ? 1 : 0,
        inputs && delegated !== null ? 1 : 0,
      );
      // A Ready Ticket's intent names the revision it hands out: the one
      // before ends, a new one is open for this revision. One that waits for
      // a person or the lead gets none: an edit is not the word that starts it again.
      if (t.state === "ready") {
        retireTx(tx, t.id, by.now);
        if (waits === null) openTx(tx, t.id, t.rev + 1, retryPurpose(tx, t, t.purpose), by.now);
      } else if (t.state === "review") {
        retireTx(tx, t.id, by.now);
        tx.query("UPDATE work_tickets SET holder=NULL WHERE id=?1").run(t.id);
        if (!inputs && waits !== "person" && t.candidate_id !== null)
          openTx(tx, t.id, t.rev + 1, "review", by.now);
      }
      logTx(
        tx,
        "ticket",
        t.id,
        t.rev + 1,
        "edited",
        by.actor,
        [t.state, state],
        null,
        post.msg.id,
        by.now,
      );
      if (inputs && (t.fix_round > 0 || t.escalated)) {
        logTx(
          tx,
          "ticket",
          t.id,
          t.rev + 1,
          COUNT_RESTARTED,
          by.actor,
          [t.state, state],
          COUNT_RESTARTED_NOTE,
          post.msg.id,
          by.now,
        );
      }
      changedTx(tx, "ticket", t.id, t.chat_id, state, t.rev + 1, by.now);
      const done = ticketTx(tx, t.id);
      if (done === null) throw new StoreError({ kind: "not_found" });
      return done;
    }),
  );
}
