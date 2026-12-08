/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Request of a Ticket that left the queue (split from queue-finish.ts).

import type { Database } from "bun:sqlite";
import { StoreError } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import type { Lines } from "./queue-finish.ts";
import { type By, changedTx, logTx, requestTx, type Ticket } from "./work.ts";
import { askStateTx } from "./work-ask-answer.ts";
import { lineTx } from "./work-run-end.ts";

/**
 * The Request of a Ticket that left the queue settles when it has no open
 * Ticket left. A cancel waiting for the last landing is made. A Request in
 * Building is done when that last Ticket `landed` (owner, 2026-12-05: it
 * closes by itself, a person does not close it by hand); when that Ticket was
 * cancelled, nothing new landed, so it stays in Building and says so.
 */
export function requestLine(
  db: ProjectDb,
  tx: Database,
  t: Ticket,
  by: By,
  lines: Lines,
  landed: boolean,
): void {
  const r = requestTx(tx, t.request_id);
  if (r === null) throw new StoreError({ kind: "not_found" });
  const open = tx
    .query<{ x: number }, [string]>(
      `SELECT EXISTS(SELECT 1 FROM work_tickets
            WHERE request_id=?1 AND state NOT IN ('done','cancelled','superseded')) AS x`,
    )
    .get(r.id)?.x;
  if (open === 1) return;
  if (!r.cancel_pending && r.state !== "building") return;
  let [to, body] = landed
    ? ["done", "The last open Ticket landed. The Request is done."]
    : [r.state, "The last open Ticket was cancelled. Close the Request, or add a Ticket."];
  if (r.cancel_pending)
    [to, body] = [
      "cancelled",
      "The last landing was resolved. The Request is cancelled. Landed Tickets keep their result.",
    ];
  tx.query(
    "UPDATE work_requests SET state=?2,cancel_pending=0,rev=rev+1,updated_at=?3 WHERE id=?1",
  ).run(r.id, to, by.now);
  const line = lines.request === null ? null : lineTx(db, tx, lines.request, body, lines.max);
  logTx(
    tx,
    "request",
    r.id,
    r.rev + 1,
    "queue_settled",
    by.actor,
    [r.state, to],
    body,
    line,
    by.now,
  );
  changedTx(tx, "request", r.id, r.chat_id, to, r.rev + 1, by.now);
  if (to !== r.state) askStateTx(tx, r.id, to, by.now);
}
