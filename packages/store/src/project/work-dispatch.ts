/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board's dispatch intents (hitmeup-store project/work_dispatch.rs): a
// Ready Ticket opens one per revision; a person's change retires it with
// the Run it started.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";

/** An open intent: its Ticket, at which revision, for what. */
export interface Intent {
  ticket_id: string;
  ticket_rev: number;
  purpose: string;
}

/** Open intents in order. */
export function workDispatchOpen(db: ProjectDb): Intent[] {
  return read(db, (c) =>
    c
      .query<Intent, []>(
        `SELECT ticket_id, ticket_rev, purpose FROM work_dispatch
                 WHERE state='open' ORDER BY created_at, id`,
      )
      .all(),
  );
}

/** Retire the intent and the active Run before a person changes a Ticket. */
export function retireTx(c: Database, id: string, at: number): void {
  c.query(
    `UPDATE work_dispatch SET state='retired', ended_at=?2
         WHERE ticket_id=?1 AND state IN ('open','claimed')`,
  ).run(id, at);
  c.query(
    `UPDATE work_runs SET state='retired', why='the Ticket was moved', ended_at=?2
         WHERE ticket_id=?1 AND state='claimed'`,
  ).run(id, at);
}

/** Open an intent for Ticket `id` at revision `rev`. */
export function openTx(c: Database, id: string, rev: number, purpose: string, at: number): void {
  c.query(
    `INSERT INTO work_dispatch(id, ticket_id, ticket_rev, purpose, state, created_at)
         VALUES (?1,?2,?3,?4,'open',?5)`,
  ).run(`${id}:${rev}`, id, rev, purpose, at);
}
