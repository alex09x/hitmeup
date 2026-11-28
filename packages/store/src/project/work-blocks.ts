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
// only in their own group, never in a circle; and the notice a line gives
// when a blocker ended without its work.

import type { Database } from "bun:sqlite";
import { ticketTx } from "./work.ts";
import { rule } from "./work-sender.ts";

const DECIDE = "A person decides how to proceed.";
const HIDDEN = "Blocked by a Ticket that is not shown to you.";

/**
 * A shared line can reach readers with different history floors: in a
 * `from_join` group the blocker is not named (the scoped blocker list names
 * it to readers who may see it).
 */
export function blockerNotice(c: Database, group: string, name: string, ended: string): string {
  const bounded =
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

/** Make Ticket `id` (of group `chat`) wait for exactly `ids`. */
export function setBlocksTx(c: Database, id: string, chat: string, ids: readonly string[]): void {
  c.query("DELETE FROM work_blocks WHERE ticket_id=?1").run(id);
  const circle = c.query<{ x: number }, [string, string]>(
    `WITH RECURSIVE up(t) AS (SELECT ?1 UNION SELECT blocked_by FROM work_blocks, up
               WHERE ticket_id=up.t) SELECT EXISTS(SELECT 1 FROM up WHERE t=?2) AS x`,
  );
  const add = c.query("INSERT OR IGNORE INTO work_blocks(ticket_id, blocked_by) VALUES (?1,?2)");
  for (const b of ids) {
    const other = b === id ? null : ticketTx(c, b);
    // Of the same group only: who reads this Ticket reads what it waits for.
    if (other === null || other.chat_id !== chat)
      throw rule("A Ticket waits only for other Tickets of its own group.");
    // A circle: `id` is reached from `b` by "waits for".
    if (circle.get(b, id)?.x === 1)
      throw rule("These Tickets would wait for each other in a circle.");
    add.run(id, b);
  }
}
