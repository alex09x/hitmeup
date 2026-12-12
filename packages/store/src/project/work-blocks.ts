/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Tickets that wait for other Tickets (hitmeup-store project/work_blocks.rs):
// any Ticket of the project, of their own Request or of another one, never
// in a circle; and the notice a line gives when a blocker ended without its
// work.

import type { Database } from "bun:sqlite";
import { ticketTx } from "./work.ts";
import { rule } from "./work-sender.ts";

const DECIDE = "A person decides how to proceed.";
const HIDDEN = "Blocked by a Ticket that is not shown to you.";

/**
 * A shared line can reach readers with different history floors: in a
 * `from_join` group, or when the blocker (of group `from`) is of another
 * group, the blocker is not named (the scoped blocker list names it to
 * readers who may see it).
 */
export function blockerNotice(
  c: Database,
  group: string,
  from: string,
  name: string,
  ended: string,
): string {
  const bounded =
    from !== group ||
    c.query("SELECT 1 FROM groups WHERE id=?1 AND history='from_join'").get(group) !== null;
  return bounded
    ? `${HIDDEN} It was ${ended}. ${DECIDE}`
    : `Blocker ${name} was ${ended}. ${DECIDE}`;
}

/** Whether Ticket `id` waits for a Ticket that was cancelled or superseded. */
export function hasEndedBlocker(c: Database, id: string): boolean {
  return (
    c
      .query(
        `SELECT 1 FROM work_blocks b JOIN work_tickets t ON t.id=b.blocked_by
        WHERE b.ticket_id=?1 AND t.state IN ('cancelled','superseded')`,
      )
      .get(id) !== null
  );
}

/**
 * A Ticket just made that waits for a cancelled or superseded Ticket is
 * handed to a person: no blocker will release it any more.
 */
export function handOffEndedTx(c: Database, id: string): void {
  if (hasEndedBlocker(c, id)) c.query("UPDATE work_tickets SET waits='person' WHERE id=?1").run(id);
}

/** The id of the Ticket of this project named `name` (`code#n`), or null. */
export function ticketByName(c: Database, name: string): string | null {
  const m = /^([^#]+)#([1-9][0-9]*)$/.exec(name);
  if (m === null) return null;
  const row = c
    .query<{ id: string }, [string, number]>(
      "SELECT t.id AS id FROM work_tickets t JOIN work_requests r ON r.id=t.request_id WHERE r.code=?1 AND t.n=?2",
    )
    .get(m[1] ?? "", Number(m[2]));
  return row?.id ?? null;
}

/** The Tickets among `ids` that are not Done. */
export function notDone(c: Database, ids: readonly string[]): string[] {
  const state = c.query<{ state: string }, [string]>("SELECT state FROM work_tickets WHERE id=?1");
  return ids.filter((b) => state.get(b)?.state !== "done");
}

/**
 * Make Ticket `id` wait for exactly `ids`: Tickets of this project, of its own
 * Request or of another one (a reader who may not see a blocker is shown it
 * as hidden).
 */
export function setBlocksTx(c: Database, id: string, ids: readonly string[]): void {
  c.query("DELETE FROM work_blocks WHERE ticket_id=?1").run(id);
  const circle = c.query<{ x: number }, [string, string]>(
    `WITH RECURSIVE up(t) AS (SELECT ?1 UNION SELECT blocked_by FROM work_blocks, up
               WHERE ticket_id=up.t) SELECT EXISTS(SELECT 1 FROM up WHERE t=?2) AS x`,
  );
  const add = c.query("INSERT OR IGNORE INTO work_blocks(ticket_id, blocked_by) VALUES (?1,?2)");
  for (const b of ids) {
    if (b === id) throw rule("A Ticket does not wait for itself.");
    if (ticketTx(c, b) === null) throw rule("A Ticket waits only for Tickets of its project.");
    // A circle: `id` is reached from `b` by "waits for".
    if (circle.get(b, id)?.x === 1)
      throw rule("These Tickets would wait for each other in a circle.");
    add.run(id, b);
  }
}
