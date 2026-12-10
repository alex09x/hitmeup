/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A group waits while one of its Tickets waits for a person (no Rust
// counterpart): the Ticket may be one whose reviews failed after the stronger
// agent had its turn, one with no stronger agent, or any other that needs a
// person, or one that waits for the lead after its Runs failed in a row (a
// person may act on it the same way). The group's state is
// `waiting_for_person` and `wait_reason` names the Ticket and why; when no Ticket of the group waits any more the group is
// `working` again. A group in that state for another cause (a failed release,
// a problem nobody can take) has no `wait_reason` and is left as it is.
// Imports no other store module that writes.

import type { Database } from "bun:sqlite";

interface Waiting {
  name: string;
  note: string | null;
  /** `person` or `lead`; absent: `person`. */
  waits?: string;
}

/** The Tickets of group `groupId` that wait for a person or the lead, in the group's order. */
const waitingOf = (c: Database, groupId: string): Waiting[] =>
  c
    .query<Waiting, [string]>(
      `SELECT r.code || '#' || t.n AS name, t.note AS note, t.waits AS waits
         FROM request_group_items i JOIN work_requests r ON r.id=i.request_id
         JOIN work_tickets t ON t.request_id=r.id
        WHERE i.group_id=?1 AND t.waits IN ('person','lead') AND t.state NOT IN ('done','cancelled','superseded')
        ORDER BY i.position, t.n`,
    )
    .all(groupId);

/** What the group shows while `list` waits: the first Ticket and its reason, and how many more. */
export function reasonOf(code: string, list: Waiting[]): string {
  const [first] = list;
  if (first === undefined) return "";
  const who = first.waits === "lead" ? "the lead" : "a person";
  const why = first.note === null || first.note === "" ? `it needs ${who}.` : first.note;
  const more = list.length > 1 ? ` (${list.length - 1} more Ticket(s) wait too.)` : "";
  return `Group ${code} waits: Ticket ${first.name} waits for ${who}: ${why}${more}`.slice(
    0,
    1_000,
  );
}

/** Bring the state of every working or waiting group in line with its Tickets; how many changed. */
export function sweepWaits(c: Database, at: number): number {
  let n = 0;
  const groups = c
    .query<{ id: string; code: string; state: string; wait_reason: string | null }, []>(
      `SELECT id, code, state, wait_reason FROM request_groups
        WHERE state='working' OR (state='waiting_for_person' AND wait_reason IS NOT NULL)
        ORDER BY seq`,
    )
    .all();
  for (const g of groups) {
    const list = waitingOf(c, g.id);
    if (list.length > 0) {
      const reason = reasonOf(g.code, list);
      if (g.state === "waiting_for_person" && g.wait_reason === reason) continue;
      c.query(
        `UPDATE request_groups SET state='waiting_for_person', wait_reason=?2, rev=rev+1, updated_at=?3
          WHERE id=?1`,
      ).run(g.id, reason, at);
      n++;
    } else if (g.state === "waiting_for_person") {
      c.query(
        `UPDATE request_groups SET state='working', wait_reason=NULL, rev=rev+1, updated_at=?2
          WHERE id=?1`,
      ).run(g.id, at);
      n++;
    }
  }
  return n;
}
