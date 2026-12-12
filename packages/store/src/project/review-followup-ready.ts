/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import type { Database } from "bun:sqlite";
import { changedTx, logTx, ticketTx } from "./work.ts";
import { openTx } from "./work-dispatch.ts";

/**
 * The Request has gone to Building: its follow-ups written in Shaping (a
 * Backlog Ticket with no blockers, no wait and no plan entry) become Ready,
 * each with a build intent.
 */
export function readyFollowUpsTx(c: Database, request: string, actor: string, at: number): void {
  const ids = c
    .query<{ id: string }, [string]>(
      `SELECT t.id AS id FROM work_tickets t
        WHERE t.request_id=?1 AND t.state='backlog' AND t.waits IS NULL
          AND EXISTS(SELECT 1 FROM work_review_followups f WHERE f.ticket_id=t.id)
          AND NOT EXISTS(SELECT 1 FROM work_blocks b WHERE b.ticket_id=t.id)
          AND NOT EXISTS(SELECT 1 FROM work_shape_tickets s WHERE s.ticket_id=t.id)
        ORDER BY t.n`,
    )
    .all(request);
  for (const { id } of ids) {
    const t = ticketTx(c, id);
    if (t === null) continue;
    c.query("UPDATE work_tickets SET state='ready',rev=rev+1,updated_at=?2 WHERE id=?1").run(
      id,
      at,
    );
    openTx(c, id, t.rev + 1, "build", at);
    logTx(c, "ticket", id, t.rev + 1, "dependency", actor, ["backlog", "ready"], null, null, at);
    changedTx(c, "ticket", id, t.chat_id, "ready", t.rev + 1, at);
  }
}
