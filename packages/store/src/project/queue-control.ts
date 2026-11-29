/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a person's move or edit of a Ticket in the queue does to its entry
// (hitmeup-store project/queue_control.rs): a cancel after the landing
// intent waits for the remote, a paused landing resumes, and an edit
// retires the entry or moves its revision.

import type { Database } from "bun:sqlite";
import { StoreError } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import {
  intent,
  liveTicket,
  note as noteOf,
  report,
  reportWithNote,
  retireBeforeIntent,
} from "./queue.ts";
import type { By, Post, Ticket } from "./work.ts";
import { lineTx } from "./work-run-end.ts";
import type { TicketMove } from "./work-tickets.ts";

/** A person's move of Ticket `t` in the queue; whether the queue handled it all. */
export function queueHumanMove(
  db: ProjectDb,
  tx: Database,
  t: Ticket,
  m: TicketMove,
  by: By,
  post: Post,
): boolean {
  if (m.to === "queue") {
    queueResume(db, tx, t, by, post, m.note);
    return true;
  }
  // A landing paused after three refusals has not landed: a person may end it.
  const q = liveTicket(tx, t.id);
  if ((m.to === "cancelled" || m.to === "superseded") && q !== null && q.refusals >= 3) {
    tx.query("UPDATE work_queue SET phase='retired' WHERE id=?1").run(q.id);
    return false;
  }
  if (m.to === "cancelled" && queueCancelIntent(db, tx, t, by, post)) return true;
  retireBeforeIntent(tx, t);
  return false;
}

/** A person may ask to cancel after the intent. The remote outcome wins. */
export function queueCancelIntent(
  db: ProjectDb,
  tx: Database,
  t: Ticket,
  by: By,
  post: Post,
): boolean {
  const q = liveTicket(tx, t.id);
  if (q === null || !intent(q)) return false;
  if (q.cancel) return true;
  tx.query("UPDATE work_queue SET cancel=1 WHERE id=?1").run(q.id);
  const note = noteOf(t, "Cancellation requested. The remote decides the landing result.");
  // As in Rust, the limit is the note's length in bytes: the note is never cut.
  const line = lineTx(db, tx, post, note, new TextEncoder().encode(note).length);
  report(tx, t, by, "queue_cancel", "queue", line);
  return true;
}

/** Resume a landing paused after three refusals. */
export function queueResume(
  db: ProjectDb,
  tx: Database,
  t: Ticket,
  by: By,
  post: Post,
  note: string | null,
): void {
  const q = liveTicket(tx, t.id);
  // Any entry past the landing intent: paused after refusals, or its result unknown. The
  // server offers the move only in those two waiting states.
  if (q === null || !intent(q)) {
    throw new StoreError({
      kind: "work_rule",
      message: "This landing is not waiting for a retry.",
    });
  }
  tx.query(
    "UPDATE work_queue SET refusals=0,problem=NULL,lease_until=NULL,current_rev=?2 WHERE id=?1",
  ).run(q.id, t.rev + 1);
  tx.query("UPDATE work_tickets SET rev=rev+1,updated_at=?2 WHERE id=?1").run(t.id, by.now);
  // The API prepares this line with the project's message limit.
  const line = lineTx(db, tx, post, null, [...post.msg.body].length);
  reportWithNote(tx, { ...t, rev: t.rev + 1 }, by, "queue_resume", "queue", line, note);
}

/** An edit of Ticket `t` in the queue: new inputs retire its entry, other fields move its revision. */
export function queueEdit(tx: Database, t: Ticket, inputs: boolean): void {
  if (t.state !== "queue") return;
  if (inputs) {
    retireBeforeIntent(tx, t);
    return;
  }
  tx.query(
    `UPDATE work_queue SET current_rev=?2
        WHERE ticket_id=?1 AND phase IN ('waiting','checking','landing','unknown')`,
  ).run(t.id, t.rev + 1);
}
