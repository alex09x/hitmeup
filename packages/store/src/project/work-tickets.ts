/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Changes of a Ticket (hitmeup-store project/work_tickets.rs): made and
// moved; edits are in work-ticket-edit.ts. Who may ask is the server's
// check; here are the rules of the data, checked in the change's own
// transaction:
// - the one who asks may still write in the Ticket's group;
// - Tickets are written while their Request is in Shaping or Building, and
//   start (Ready) only when it is in Building. A new Ticket is also a change
//   of its Request: a line in the Request's thread, an entry in its journal,
//   its next revision;
// - a Ticket is Ready only when every Ticket it waits for is Done;
// - a Ready Ticket has one open intent to hand it out; any later move ends
//   that intent;
// - a Ticket in the Queue is not edited or cancelled here: what the base
//   branch holds decides it.

import type { Database } from "bun:sqlite";
import type { LandingMode } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { lookup, type Once, type OpRecord, record } from "../ops.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { writeTx } from "./messages.ts";
import { queueHumanMove } from "./queue-control.ts";
import { supersededLine } from "./queue-request-line.ts";
import { sourceBlocks } from "./review-followup-source.ts";
import {
  atRev,
  type By,
  changedTx,
  logTx,
  type Post,
  personMayAct,
  requestTx,
  type Ticket,
  ticketTx,
} from "./work.ts";
import { holdRefusal } from "./work-ask.ts";
import { withdrawOfTicket } from "./work-ask-end.ts";
import { handOffEndedTx, notDone, setBlocksTx } from "./work-blocks.ts";
import { blocked, pending } from "./work-comments.ts";
import {
  cancelPeer,
  inbound,
  moveGuard,
  originMove,
  part,
  peerOne,
  peerProfile,
  retryPurpose,
} from "./work-delegate.ts";
import { openTx, retireTx } from "./work-dispatch.ts";
import {
  COUNT_RESTARTED,
  COUNT_RESTARTED_NOTE,
  isPerson,
  limitTx,
  mayReturn,
} from "./work-fix-rounds.ts";
import { manualCandidate } from "./work-review.ts";
import { blockersTx, rule, senderTx } from "./work-sender.ts";
import { getShape, releaseDependents } from "./work-shape.ts";
import { readyToReviewTx } from "./work-ticket-review.ts";

/** A Ticket to make (in Backlog). */
export interface NewTicket {
  id: string;
  request_id: string;
  /** The number the caller read as the Request's next one. */
  n: number;
  title: string;
  text: string;
  /** JSON list of `{"id", "text"}`. */
  criteria: string;
  profile: string | null;
  /** Ids of the Tickets it waits for. */
  blocked_by: readonly string[];
}

/** A move of a Ticket. */
export interface TicketMove {
  to: string;
  /** Why it waits in its new state, if it does. */
  waits: string | null;
  /** Who holds it (a move to Running). */
  holder: string | null;
  note: string | null;
  body_chars: number;
  /**
   * The landing mode a person chose at acceptance (a move to Accepted); null
   * or left out: the project's mode applies. The caller has checked that a
   * person chose it.
   */
  landing?: LandingMode | null;
}

const notFound = () => new StoreError({ kind: "not_found" });

/**
 * Make Ticket `t` with its first line `post`, and the line `parent` in its
 * Request's thread, for the Request at revision `requestRev`. A repeat with
 * the same key (`op`) answers with the id made then.
 */
export function workNewTicket(
  db: ProjectDb,
  t: NewTicket,
  requestRev: number,
  by: By,
  post: Post,
  parent: Post,
  op: OpRecord | null,
): Once<Ticket> {
  return write(db, (c) =>
    immediate(c, (tx): Once<Ticket> => {
      if (op !== null) {
        const replayed = lookup(tx, op, by.now);
        if (replayed !== null) return { replayed };
      }
      const r = requestTx(tx, t.request_id);
      if (r === null) throw notFound();
      atRev(r.rev, requestRev);
      if (r.next_ticket !== t.n) throw new StoreError({ kind: "stale", rev: r.rev });
      senderTx(tx, db.projectId, r.chat_id, by, r.created_seq);
      peerOne(tx, r.id, 1);
      peerProfile(tx, r.id, t.profile);
      const shape = getShape(tx, r.id);
      if (shape !== null && shape.status !== "manual" && shape.status !== "accepted") {
        throw rule(
          "While the Coordinator shapes this Request, write the spec by hand to start writing Tickets by hand.",
        );
      }
      if ((r.state !== "shaping" && r.state !== "building") || r.cancel_pending) {
        throw rule(
          `Tickets are written while the Request is in Shaping or Building; it is in ${r.state}.`,
        );
      }
      // A follow-up Request's Tickets also wait for its source until it is Done.
      const blocks = [...new Set([...t.blocked_by, ...sourceBlocks(tx, r.id)])];
      // In Building, a Ticket with no open blocker starts at once.
      const ready = r.state === "building" && notDone(tx, blocks).length === 0;
      const state = ready ? "ready" : "backlog";
      const seq = writeTx(db, tx, post.msg, [], post.recipients, post.limits);
      writeTx(db, tx, parent.msg, [], parent.recipients, parent.limits);
      tx.query(
        `INSERT INTO work_tickets(id, request_id, n, title, text, criteria, profile, state,
                   thread_id, created_by, created_at, updated_at, created_seq)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?12,?8,?9,?10,?10,?11)`,
      ).run(
        t.id,
        r.id,
        t.n,
        t.title,
        t.text,
        t.criteria,
        t.profile,
        post.msg.id,
        by.actor,
        by.now,
        seq,
        state,
      );
      setBlocksTx(tx, t.id, blocks);
      handOffEndedTx(tx, t.id);
      if (ready) openTx(tx, t.id, 1, "build", by.now);
      tx.query(
        "UPDATE work_requests SET next_ticket=next_ticket+1, rev=rev+1, updated_at=?2 WHERE id=?1",
      ).run(r.id, by.now);
      logTx(tx, "ticket", t.id, 1, "created", by.actor, [null, state], null, post.msg.id, by.now);
      changedTx(tx, "ticket", t.id, r.chat_id, state, 1, by.now);
      // The Request changed too: its journal and its thread say so.
      const name = `${r.code}#${t.n}`;
      logTx(
        tx,
        "request",
        r.id,
        r.rev + 1,
        "ticket",
        by.actor,
        [r.state, r.state],
        name,
        parent.msg.id,
        by.now,
      );
      changedTx(tx, "request", r.id, r.chat_id, r.state, r.rev + 1, by.now);
      if (op !== null) record(tx, { ...op, response: t.id });
      const out = ticketTx(tx, t.id);
      if (out === null) throw notFound();
      return { done: out };
    }),
  );
}

/** Move Ticket `id` (at `ifRev`) as `m` says. */
export function workMoveTicket(
  db: ProjectDb,
  id: string,
  ifRev: number,
  m: TicketMove,
  by: By,
  post: Post,
): Ticket {
  return write(db, (c) => immediate(c, (tx) => moveTicketTx(db, tx, id, ifRev, m, by, post)));
}

/** workMoveTicket inside the caller's transaction. */
export function moveTicketTx(
  db: ProjectDb,
  tx: Database,
  id: string,
  ifRev: number,
  m: TicketMove,
  by: By,
  post: Post,
): Ticket {
  const t = ticketTx(tx, id);
  if (t === null) throw notFound();
  atRev(t.rev, ifRev);
  senderTx(tx, db.projectId, t.chat_id, by, t.request_seq);
  const from = t.state;
  if (m.to === "accepted" && (blocked(tx, id) || pending(tx, id))) {
    throw rule("An open comment needs an answer or a person's decision before acceptance.");
  }
  if (m.to === "ready" && blocked(tx, id) && !pending(tx, id)) {
    throw rule("Settle the open comment or return it with feedback first.");
  }
  moveGuard(tx, t, m.to);
  // An open ask holds the Ticket in Backlog as an open blocker does; a Ticket
  // that ends takes its ask back with it.
  if (m.to === "ready" || m.to === "running") {
    const held = holdRefusal(tx, t.id);
    if (held !== null) throw held;
  }
  if (m.to === "cancelled" || m.to === "superseded") withdrawOfTicket(db, tx, t.id, by);
  originMove(tx, t, m.to, by);
  if (m.to === "cancelled") cancelPeer(tx, t.request_id, t.id, by.now);
  if (m.to === "accepted" && inbound(tx, t.request_id) !== null) {
    throw rule("The origin decides whether to accept this work.");
  }
  if (from === "queue" && queueHumanMove(db, tx, t, m, by, post)) {
    const out = ticketTx(tx, id);
    if (out === null) throw notFound();
    return out;
  }
  // A person sends a Ready Ticket's candidate back to Review (work-ticket-review.ts).
  if (from === "ready" && m.to === "review") return readyToReviewTx(db, tx, t, m.note, by, post);
  // Ready to Ready is the word of a person that starts a Ticket again after
  // its Runs failed in a row (it waits for the lead) or that waits for a
  // person: only then.
  if (from === "ready" && m.to === "ready" && !personMayAct(t.waits)) {
    throw rule("The Ticket is Ready already: a Runner takes it when one is free.");
  }
  const returning = m.to === "ready" && (from === "review" || from === "queue");
  let purpose = t.purpose;
  // A person's return from Review counts as a failed review: below the limit an
  // ordinary fix round, at the limit the stronger agent's fix (round kept).
  let escalate = false;
  let restart = false;
  if (m.to === "ready") {
    const r = requestTx(tx, t.request_id);
    if (r === null) throw notFound();
    if (r.state !== "building" || r.cancel_pending) {
      throw rule(
        `Tickets start when their Request is in Building; ${r.code} is in ${r.state}. Accept its spec first.`,
      );
    }
    if (part(tx, t.id) === null) {
      const open = blockersTx(tx, t.id)
        .filter((b) => b.state !== "done")
        .map((b) => b.name);
      if (open.length > 0) throw new StoreError({ kind: "blocked", by: open.join(", ") });
    }
    // Back from a review or from the Queue: a round of fixes.
    if (returning) {
      if (!mayReturn(tx, t, by.actor)) {
        throw rule("The fix rounds of this Ticket are used. A person accepts it or cancels it.");
      }
      purpose = "fix";
      escalate = from === "review" && t.fix_round >= limitTx(tx);
      // A person's return with a note starts the count again: a normal fix
      // round, no escalation, so the new word is tried.
      if (from === "review" && m.note !== null && m.note.trim() !== "" && isPerson(tx, by.actor)) {
        restart = true;
        escalate = false;
      }
    }
  }
  if (m.to === "running" && m.holder === null)
    throw rule("A Ticket runs only when someone holds it.");
  let accepted: string | null = null;
  if (m.to === "accepted")
    accepted = from === "queue" ? t.accepted_candidate_id : manualCandidate(tx, t);
  writeTx(db, tx, post.msg, [], post.recipients, post.limits);
  const holder = m.to === "running" ? m.holder : null;
  tx.query(
    // Set to Ready by this way, its failed Runs count from 0 again.
    `UPDATE work_tickets SET state=?2, purpose=?3, accepted_candidate_id=?4, waits=?5, holder=?6,
                   note=?7, rev=rev+1, updated_at=?8,
                   fix_round=CASE WHEN ?13 THEN 0 ELSE fix_round+?11 END,
                   review_returns=CASE WHEN ?13 OR ?2='accepted' THEN 0 ELSE review_returns END,
                   review_cap_fix=CASE WHEN ?13 OR ?2='accepted' THEN 0 ELSE review_cap_fix END,
                   escalated=CASE WHEN ?13 THEN 0 WHEN ?12 THEN 1 ELSE escalated END,
                   fix_source_id=CASE WHEN ?9 AND candidate_id IS NOT NULL THEN candidate_id ELSE fix_source_id END,
                   candidate_id=CASE WHEN ?9 THEN NULL ELSE candidate_id END,
                   queue_hold=CASE WHEN ?2='accepted' AND ?10='queue' THEN 1
                                   WHEN ?2='accepted' THEN 0 ELSE queue_hold END,
                   failed_runs=CASE WHEN ?2='ready' THEN 0 ELSE failed_runs END WHERE id=?1`,
  ).run(
    t.id,
    m.to,
    purpose,
    accepted,
    m.waits,
    holder,
    m.note,
    by.now,
    returning ? 1 : 0,
    from,
    returning && !escalate ? 1 : 0,
    escalate ? 1 : 0,
    restart ? 1 : 0,
  );
  // A person's choice at acceptance replaces the one before; a Ticket the Queue
  // sent back and a person accepts again keeps its choice unless they make another.
  if (m.to === "accepted" && (m.landing !== undefined || from !== "queue")) {
    if (m.landing == null) tx.query("DELETE FROM work_ticket_landing WHERE ticket_id=?1").run(t.id);
    else {
      tx.query(
        `INSERT INTO work_ticket_landing(ticket_id,landing) VALUES (?1,?2)
           ON CONFLICT(ticket_id) DO UPDATE SET landing=excluded.landing`,
      ).run(t.id, m.landing);
    }
  }
  // The intent to hand it out lives while it is Ready (open) or held through
  // a claim: any move here ends the one before.
  retireTx(tx, t.id, by.now);
  if (m.to === "ready") openTx(tx, t.id, t.rev + 1, retryPurpose(tx, t, purpose), by.now);
  logTx(
    tx,
    "ticket",
    t.id,
    t.rev + 1,
    "moved",
    by.actor,
    [from, m.to],
    m.note,
    post.msg.id,
    by.now,
  );
  if (restart) {
    logTx(
      tx,
      "ticket",
      t.id,
      t.rev + 1,
      COUNT_RESTARTED,
      by.actor,
      [from, m.to],
      COUNT_RESTARTED_NOTE,
      post.msg.id,
      by.now,
    );
  }
  changedTx(tx, "ticket", t.id, t.chat_id, m.to, t.rev + 1, by.now);
  if (m.to === "cancelled" || m.to === "superseded") {
    releaseDependents(db, tx, t, by, post, m.body_chars, m.to, null);
  }
  if (m.to === "superseded") supersededLine(db, tx, t, by, post, m.body_chars);
  const out = ticketTx(tx, t.id);
  if (out === null) throw notFound();
  return out;
}
