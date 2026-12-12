/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The source Ticket of a follow-up Request opened as a Request of its own: the
// Tickets made in that Request wait for it until it is Done.

import type { Database } from "bun:sqlite";

/**
 * Record Ticket `source` on the new follow-up Request `request`, unless the
 * source is Done (or gone). A cancelled or superseded source is recorded: its
 * work never landed, so what follows it waits for a person.
 */
export function recordSourceTx(c: Database, request: string, source: string): void {
  const row = c
    .query<{ state: string }, [string]>("SELECT state FROM work_tickets WHERE id=?1")
    .get(source);
  if (row === null || row.state === "done") return;
  c.query("INSERT OR IGNORE INTO work_request_sources(request_id, ticket_id) VALUES (?1,?2)").run(
    request,
    source,
  );
}

/**
 * What a Ticket made now in Request `request` waits for on account of its
 * recorded source: the source, unless it is Done at this moment.
 */
export function sourceBlocks(c: Database, request: string): string[] {
  const row = c
    .query<{ id: string }, [string]>(
      `SELECT s.ticket_id AS id FROM work_request_sources s JOIN work_tickets t ON t.id=s.ticket_id
        WHERE s.request_id=?1 AND t.state<>'done'`,
    )
    .get(request);
  return row === null ? [] : [row.id];
}
