/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Changes of a Request (hitmeup-store project/work_requests.rs): made, its
// spec written, moved, cancelled. Who may ask is the server's check; here
// are the rules of the data, checked in the change's own transaction:
// - the one who asks may still write in the Request's group;
// - a Request goes to Building only with a spec (the one accepted is named
//   by its revision);
// - it is Done only when none of its Tickets is open;
// - a cancel cancels its open Tickets too, each with a line in its own
//   thread. A Ticket in the Queue is past what a cancel can stop by itself:
//   the Request then keeps its state with `cancel_pending`, the line says
//   that (never "cancelled"), and it does not move until a cancel asked
//   again finds no Ticket in the Queue.

import type { Database } from "bun:sqlite";
import { write } from "../conn.ts";
import { isKind, StoreError } from "../error.ts";
import { lookup, type Once, type OpRecord, record } from "../ops.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { writeTx } from "./messages.ts";
import { readyFollowUpsTx } from "./review-followup-ready.ts";
import {
  atRev,
  type By,
  changedTx,
  logTx,
  type Post,
  type Request,
  type RequestPriority,
  requestTx,
  ticketTx,
} from "./work.ts";
import { askStateTx } from "./work-ask-answer.ts";
import { withdrawOfTicket } from "./work-ask-end.ts";
import { cancelPeer, originMove, peerWriting } from "./work-delegate.ts";
import { retireTx } from "./work-dispatch.ts";
import { rule, senderTx } from "./work-sender.ts";
import { acceptPlan, getShape, human, releaseDependents, retireShape } from "./work-shape.ts";

/** A Request to make. */
export interface NewRequest {
  id: string;
  code: string;
  title: string;
  text: string;
  /** The group its thread is in. Its thread is the first line's message. */
  chat_id: string;
  /** `normal` when not given. */
  priority?: RequestPriority;
}

/** The lines a move of a Request writes. */
export interface MoveLines {
  /** The line in the Request's thread for the move as asked. */
  post: Post;
  /** What that line says instead when a cancel must wait for a Ticket in the Queue. */
  pending_body: string;
  /** For a cancel: the line in the thread of each open Ticket, by its id. */
  tickets: readonly (readonly [string, Post])[];
  body_chars: number;
}

const notFound = () => new StoreError({ kind: "not_found" });

/** Cancel every open Ticket of `r` that a cancel can stop, each with its line; how many are left in the Queue. */
function cancelTicketsTx(
  db: ProjectDb,
  tx: Database,
  r: Request,
  lines: MoveLines,
  by: By,
): number {
  const open = tx
    .query<{ id: string; state: string; rev: number }, [string]>(
      `SELECT id, state, rev FROM work_tickets t WHERE request_id=?1
             AND state NOT IN ('done','cancelled','superseded')
             AND (state<>'queue' OR EXISTS(SELECT 1 FROM work_queue q
                  WHERE q.ticket_id=t.id AND q.phase IN ('waiting','checking'))) ORDER BY n`,
    )
    .all(r.id);
  for (const { id, state: from, rev } of open) {
    if (from === "queue") {
      tx.query(
        "UPDATE work_queue SET phase='retired' WHERE ticket_id=?1 AND phase IN ('waiting','checking')",
      ).run(id);
    }
    // A Ticket the caller did not see: the Request is not as read.
    const post = lines.tickets.find(([t]) => t === id)?.[1];
    if (post === undefined) throw new StoreError({ kind: "stale", rev: r.rev });
    writeTx(db, tx, post.msg, [], post.recipients, post.limits);
    tx.query(
      `UPDATE work_tickets SET state='cancelled', waits=NULL, holder=NULL, rev=?2,
                   note='its Request was cancelled', updated_at=?3 WHERE id=?1`,
    ).run(id, rev + 1, by.now);
    retireTx(tx, id, by.now);
    logTx(
      tx,
      "ticket",
      id,
      rev + 1,
      "moved",
      by.actor,
      [from, "cancelled"],
      "its Request was cancelled",
      post.msg.id,
      by.now,
    );
    changedTx(tx, "ticket", id, r.chat_id, "cancelled", rev + 1, by.now);
    const blocker = ticketTx(tx, id);
    if (blocker === null) throw notFound();
    originMove(tx, blocker, "cancelled", by);
    withdrawOfTicket(db, tx, id, by);
    releaseDependents(db, tx, blocker, by, post, lines.body_chars, "cancelled", r.id);
  }
  return (
    tx
      .query<{ n: number }, [string]>(
        "SELECT COUNT(*) AS n FROM work_tickets WHERE request_id=?1 AND state='queue'",
      )
      .get(r.id)?.n ?? 0
  );
}

/** A unique name taken reads as `name_taken`. */
export function taken(e: unknown): unknown {
  return isKind(e, "sqlite") &&
    e.detail.kind === "sqlite" &&
    e.detail.code?.startsWith("SQLITE_CONSTRAINT")
    ? new StoreError({ kind: "name_taken" })
    : e;
}

/** Make Request `r` (in Inbox) with its first line `post`, inside the transaction `tx`. */
export function newRequestTx(
  db: ProjectDb,
  tx: Database,
  r: NewRequest,
  by: By,
  post: Post,
  note: string | null = null,
): Request {
  senderTx(tx, db.projectId, r.chat_id, by, null);
  return insertRequestTx(db, tx, r, by, post, note);
}

/** Insert an Inbox Request after the caller has authorized the operation. */
export function insertRequestTx(
  db: ProjectDb,
  tx: Database,
  r: NewRequest,
  by: By,
  post: Post,
  note: string | null = null,
): Request {
  const seq = writeTx(db, tx, post.msg, [], post.recipients, post.limits);
  try {
    tx.query(
      `INSERT INTO work_requests(id, code, title, text, state, chat_id, thread_id,
               created_by, created_at, updated_at, created_seq, priority)
             VALUES (?1,?2,?3,?4,'inbox',?5,?6,?7,?8,?8,?9,?10)`,
    ).run(
      r.id,
      r.code,
      r.title,
      r.text,
      r.chat_id,
      post.msg.id,
      by.actor,
      by.now,
      seq,
      r.priority ?? "normal",
    );
  } catch (e) {
    throw taken(StoreError.from(e));
  }
  logTx(tx, "request", r.id, 1, "created", by.actor, [null, "inbox"], note, post.msg.id, by.now);
  changedTx(tx, "request", r.id, r.chat_id, "inbox", 1, by.now);
  const out = requestTx(tx, r.id);
  if (out === null) throw notFound();
  return out;
}

/** Make Request `r` (in Inbox) with its first line `post`. A repeat with the same key (`op`) answers with the id made then. */
export function workNewRequest(
  db: ProjectDb,
  r: NewRequest,
  by: By,
  post: Post,
  op: OpRecord | null,
): Once<Request> {
  return write(db, (c) =>
    immediate(c, (tx): Once<Request> => {
      if (op !== null) {
        const replayed = lookup(tx, op, by.now);
        if (replayed !== null) return { replayed };
      }
      const out = newRequestTx(db, tx, r, by, post);
      if (op !== null) record(tx, { ...op, response: r.id });
      return { done: out };
    }),
  );
}

/** Write `spec` as the spec of Request `id` (at `ifRev`, in Shaping). */
export function workSetSpec(
  db: ProjectDb,
  id: string,
  ifRev: number,
  spec: string,
  by: By,
  post: Post,
): Request {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const r = requestTx(tx, id);
      if (r === null) throw notFound();
      peerWriting(tx, r.id);
      atRev(r.rev, ifRev);
      senderTx(tx, db.projectId, r.chat_id, by, r.created_seq);
      if (r.state !== "shaping" || r.cancel_pending) {
        throw rule(`The spec is written while the Request is in Shaping; it is in ${r.state}.`);
      }
      if (getShape(tx, r.id) !== null) {
        human(tx, db.projectId, r, by);
        retireShape(tx, r.id);
      }
      writeTx(db, tx, post.msg, [], post.recipients, post.limits);
      tx.query(
        "UPDATE work_requests SET spec=?2, spec_rev=spec_rev+1, rev=rev+1, updated_at=?3 WHERE id=?1",
      ).run(r.id, spec, by.now);
      logTx(
        tx,
        "request",
        r.id,
        r.rev + 1,
        "spec",
        by.actor,
        ["shaping", "shaping"],
        null,
        post.msg.id,
        by.now,
      );
      changedTx(tx, "request", r.id, r.chat_id, "shaping", r.rev + 1, by.now);
      const out = requestTx(tx, r.id);
      if (out === null) throw notFound();
      return out;
    }),
  );
}

/**
 * Move Request `id` (at `ifRev`) to state `to`, with the words `note`. The
 * result is the Request as it is then: after a cancel that waits for a
 * Ticket in the Queue, its state is as before and `cancel_pending` is set.
 */
export function workMoveRequest(
  db: ProjectDb,
  id: string,
  ifRev: number,
  to: string,
  note: string | null,
  by: By,
  lines: MoveLines,
): Request {
  return write(db, (c) =>
    immediate(c, (tx) => moveRequestTx(db, tx, id, ifRev, to, note, by, lines)),
  );
}

/** `workMoveRequest` inside the transaction `tx`. */
export function moveRequestTx(
  db: ProjectDb,
  tx: Database,
  id: string,
  ifRev: number,
  to: string,
  note: string | null,
  by: By,
  lines: MoveLines,
): Request {
  const r = requestTx(tx, id);
  if (r === null) throw notFound();
  atRev(r.rev, ifRev);
  senderTx(tx, db.projectId, r.chat_id, by, r.created_seq);
  if (r.cancel_pending && to !== "cancelled") {
    throw rule(
      "A cancel of this Request waits for a Ticket that is landing; it does not move until that Ticket's result is known.",
    );
  }
  if (r.approval === "pending") {
    throw rule(
      "This Request waits for approval of its external author. Approve or reject it first.",
    );
  }
  // A cancel that leaves a Ticket in the Queue waits for it.
  let waits = false;
  if (to === "shaping") peerWriting(tx, r.id);
  else if (to === "building") {
    if (r.spec === null)
      throw rule("Write the spec first: a Request is built from an accepted spec.");
    acceptPlan(db, tx, r, by, lines.post);
    readyFollowUpsTx(tx, r.id, by.actor, by.now);
  } else if (to === "done") {
    const open = tx
      .query<{ name: string }, [string, string]>(
        `SELECT ?2 || '#' || n AS name FROM work_tickets WHERE request_id=?1
                             AND state NOT IN ('done','cancelled','superseded') ORDER BY n`,
      )
      .all(r.id, r.code)
      .map((x) => x.name);
    if (open.length > 0)
      throw rule(`These Tickets are still open: ${open.join(", ")}. End or cancel them first.`);
  } else if (to === "cancelled") {
    waits = cancelTicketsTx(db, tx, r, lines, by) > 0;
    retireShape(tx, r.id);
    cancelPeer(tx, r.id, null, by.now);
  }
  const state = waits ? r.state : to;
  // The line says what was done, not what was asked.
  const msg = waits ? { ...lines.post.msg, body: lines.pending_body } : lines.post.msg;
  writeTx(db, tx, msg, [], lines.post.recipients, lines.post.limits);
  const accepted = to === "building" ? r.spec_rev : null;
  tx.query(
    `UPDATE work_requests SET state=?2, cancel_pending=?3, rev=rev+1, updated_at=?4,
                   accepted_spec_rev=COALESCE(?5, accepted_spec_rev) WHERE id=?1`,
  ).run(r.id, state, waits ? 1 : 0, by.now, accepted);
  const op = waits ? "cancel_pending" : "moved";
  logTx(tx, "request", r.id, r.rev + 1, op, by.actor, [r.state, state], note, msg.id, by.now);
  changedTx(tx, "request", r.id, r.chat_id, state, r.rev + 1, by.now);
  if (state !== r.state) askStateTx(tx, r.id, state, by.now);
  const out = requestTx(tx, r.id);
  if (out === null) throw notFound();
  return out;
}
