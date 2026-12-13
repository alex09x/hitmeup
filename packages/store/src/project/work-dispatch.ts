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
import { now, type ProjectDb } from "./index.ts";
import { heldByGroupTx } from "./request-groups-order.ts";
import { effectiveTx } from "./settings.ts";

/** When this revision became available for review. An open intent keeps its ID when its revision advances. */
export function workReviewReadyAt(db: ProjectDb, id: string, rev: number): number | null {
  return read(
    db,
    (c) =>
      c
        .query<{ created_at: number }, [string, number, string]>(
          `SELECT created_at FROM work_dispatch
            WHERE ticket_id=?1 AND state IN ('open','claimed') AND ticket_rev=?2 AND purpose='review'
            UNION ALL
            SELECT created_at FROM work_dispatch WHERE id=?3 AND ticket_rev=?2 AND purpose='review'
            LIMIT 1`,
        )
        .get(id, rev, `${id}:${rev}`)?.created_at ?? null,
  );
}

/** An open intent: its Ticket, at which revision, for what. */
export interface Intent {
  ticket_id: string;
  ticket_rev: number;
  purpose: string;
}

export const INFRASTRUCTURE_NOTE = "Waiting for infrastructure: ";

/**
 * The one decision of which open intents a role may be told about or may
 * claim: those whose Request is not held by its group (request-groups-order.ts).
 * `held` carries the heldByGroupTx text for the rest.
 */
export function splitHeldTx<T extends { request_id: string }>(
  c: Database,
  rows: readonly T[],
): { workable: T[]; held: { row: T; why: string }[] } {
  const workable: T[] = [];
  const held: { row: T; why: string }[] = [];
  for (const row of rows) {
    const why = heldByGroupTx(c, row.request_id);
    if (why === null) workable.push(row);
    else held.push({ row, why });
  }
  return { workable, held };
}

/**
 * Open intents in order. The Ticket of a Request that waits for its turn in a
 * group (request-groups-order.ts) has none yet: its intent opens for a Run
 * once the Requests before it have landed.
 */
export function workDispatchOpen(db: ProjectDb): Intent[] {
  return workDispatchSplit(db).workable;
}

type OpenRow = Intent & { request_id: string };

const bare = ({ ticket_id, ticket_rev, purpose }: OpenRow): Intent => ({
  ticket_id,
  ticket_rev,
  purpose,
});

/** The open intents a role may claim, and those a group holds with the hold text. */
export function workDispatchSplit(db: ProjectDb): {
  workable: Intent[];
  held: (Intent & { why: string })[];
} {
  return read(db, (c) => {
    const rows = c
      .query<OpenRow, [number, number]>(
        `SELECT d.ticket_id AS ticket_id, d.ticket_rev AS ticket_rev, d.purpose AS purpose,
                t.request_id AS request_id
           FROM work_dispatch d JOIN work_tickets t ON t.id=d.ticket_id
          WHERE d.state='open' AND d.created_at<=?1
            AND (d.purpose<>'review' OR t.review_rounds<?2)
          ORDER BY d.created_at, d.id`,
      )
      .all(now(db), effectiveTx(c, "max_review_rounds"));
    const { workable, held } = splitHeldTx(c, rows);
    return {
      workable: workable.map(bare),
      held: held.map(({ row, why }) => ({ ...bare(row), why })),
    };
  });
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

/** Open an intent for Ticket `id` at revision `rev`. A future timestamp delays dispatch. */
export function openTx(
  c: Database,
  id: string,
  rev: number,
  purpose: string,
  at: number,
  rebase = false,
): void {
  c.query(
    `INSERT INTO work_dispatch(id, ticket_id, ticket_rev, purpose, state, created_at, rebase)
         VALUES (?1,?2,?3,?4,'open',?5,?6)`,
  ).run(`${id}:${rev}`, id, rev, purpose, at, rebase ? 1 : 0);
}
