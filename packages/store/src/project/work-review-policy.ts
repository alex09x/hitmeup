/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A review no Runner may take with the policy offered (hitmeup-store
// project/work_review.rs): the Ticket waits for one, with a note.

import type { Database } from "bun:sqlite";
import type { ProjectDb } from "./index.ts";
import { type By, changedTx, logTx, type Post, type Ticket } from "./work.ts";
import { openTx } from "./work-dispatch.ts";
import { retireIntent } from "./work-review.ts";
import { lineTx } from "./work-run-end.ts";

/** A review no Runner may take with the policy offered: the Ticket waits for one, with a note. */
export function noteReviewPolicy(
  db: ProjectDb,
  tx: Database,
  ticket: Ticket,
  post: Post,
  by: By,
  max: number,
): void {
  if (ticket.waits === "no_runner") return;
  const rev = ticket.rev + 1;
  const note =
    "No Runner may take this review with the policy offered. Allow the candidate's repository and check profile revision, or review it by hand.";
  const line = lineTx(db, tx, post, note, max);
  retireIntent(tx, ticket, by.now);
  tx.query("UPDATE work_tickets SET waits='no_runner', rev=?2, updated_at=?3 WHERE id=?1").run(
    ticket.id,
    rev,
    by.now,
  );
  openTx(tx, ticket.id, rev, "review", by.now);
  logTx(
    tx,
    "ticket",
    ticket.id,
    rev,
    "review_waits",
    by.actor,
    ["review", "review"],
    note,
    line,
    by.now,
  );
  changedTx(tx, "ticket", ticket.id, ticket.chat_id, "review", rev, by.now);
}
