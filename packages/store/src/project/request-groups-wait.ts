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
// counterpart): the Ticket may be one whose lead rounds are used, one that no
// agent can lead, or any other that needs a person. A Ticket that waits for
// the lead (`waits='lead'`) is still in progress: the lead decides, not a
// person. The group's state is `waiting_for_person` and `wait_reason` names
// the Ticket and why; when no Ticket of the group waits any more the group is
// `working` again. A group in that state for another cause (a failed release,
// a problem nobody can take) has no `wait_reason` and is left as it is.
// A working group also waits while the worker lane reports why it does not
// take the group's wanted merge Run (`merge_refused`, kept in its own columns,
// request-groups-merge-refused.ts). A Ticket's reason has priority: the merge
// reason is shown only when no Ticket waits, and is kept, not cleared, while
// one does. A merging group whose sync is wanted waits on its merge reason
// too; it keeps its phase (`merge_refused_merging`, the time it entered
// merging) and goes back to merging once the reason is gone, so a retried
// merge Run still lands the sync and sends the group to full_test; the Queue
// keeps its sync job meanwhile, and its `synced` ends the wait the same way
// (request-groups-end.ts, request-groups-refusal.ts). A merge
// reason not reported again within the expiry, or whose merge is no longer
// wanted, is withdrawn here.
// Imports no other store module that writes.

import type { Database } from "bun:sqlite";
import { GROUP_MERGE_REFUSAL_EXPIRY_MS } from "@hitmeup/proto";
import { freeToChange } from "./request-groups-consolidation.ts";

export interface Waiting {
  name: string;
  note: string | null;
  waits?: string;
}

/** A group's row as the waits read it. */
interface WaitRow {
  id: string;
  code: string;
  state: string;
  wait_reason: string | null;
  merge_refused: string | null;
  merge_refused_merging: number | null;
}

const WAIT_COLS = "id, code, state, wait_reason, merge_refused, merge_refused_merging";

/** The columns of a merge reason, cleared (for an UPDATE of request_groups). */
export const REFUSAL_CLEARED =
  "merge_refused=NULL, merge_refused_first=NULL, merge_refused_last=NULL, merge_refused_told=0";

/** SQL: the groups the waits align: working, waiting with a reason of this module, merging with a merge reason. */
const ALIGNED = `(state='working' OR (state='waiting_for_person' AND wait_reason IS NOT NULL)
  OR (state='merging' AND merge_refused IS NOT NULL))`;

/** SQL: a Ticket of group `t` (a table name or alias) waits for a person. */
const ticketWaits = (t: string) =>
  `EXISTS (SELECT 1 FROM request_group_items wi JOIN work_tickets wt ON wt.request_id=wi.request_id
            WHERE wi.group_id=${t}.id AND wt.waits='person'
              AND wt.state NOT IN ('done','cancelled','superseded'))`;

/** SQL: working group `t` (a table name or alias) waits only because its merge Run is not taken. */
export const refusalOnly = (t: string) =>
  `(${t}.state='waiting_for_person' AND ${t}.merge_refused IS NOT NULL
    AND ${t}.merge_refused_merging IS NULL AND ${t}.wait_reason IS NOT NULL
    AND NOT ${ticketWaits(t)})`;

/** SQL: group `t` is working, or waits only on its merge reason (it works on otherwise). */
export const workingOr = (t: string) => `(${t}.state='working' OR ${refusalOnly(t)})`;

/** SQL: group `t` is merging, or waits on the merge reason it got while merging (it merges on otherwise). */
export const mergingOr = (t: string) =>
  `(${t}.state='merging' OR (${t}.state='waiting_for_person' AND ${t}.merge_refused IS NOT NULL
    AND ${t}.merge_refused_merging IS NOT NULL))`;

/** The Tickets of group `groupId` that wait for a person, in the group's order. */
export const waitingOf = (c: Database, groupId: string): Waiting[] =>
  c
    .query<Waiting, [string]>(
      `SELECT r.code || '#' || t.n AS name, t.note AS note, t.waits AS waits
         FROM request_group_items i JOIN work_requests r ON r.id=i.request_id
         JOIN work_tickets t ON t.request_id=r.id
        WHERE i.group_id=?1 AND t.waits='person' AND t.state NOT IN ('done','cancelled','superseded')
        ORDER BY i.position, t.n`,
    )
    .all(groupId);

/** What the group shows while `list` waits: the first Ticket and its reason, and how many more. */
export function reasonOf(code: string, list: Waiting[]): string {
  const [first] = list;
  if (first === undefined) return "";
  const why = first.note === null || first.note === "" ? "it needs a person." : first.note;
  const more = list.length > 1 ? ` (${list.length - 1} more Ticket(s) wait too.)` : "";
  return `Group ${code} waits: Ticket ${first.name} waits for a person: ${why}${more}`.slice(
    0,
    1_000,
  );
}

/** What the group shows while its merge Run is not taken for `reason`. */
export const refusalText = (code: string, reason: string): string =>
  `Group ${code} waits: its merge Run is not taken: ${reason}`.slice(0, 1_000);

/** Group `g`, which waited on the merge reason it got while merging, merges on from its first time. */
function backToMergingTx(c: Database, g: WaitRow, since: number, at: number): boolean {
  c.query(
    `UPDATE request_groups SET state='merging', wait_reason=NULL, merge_refused_merging=NULL,
            rev=rev+1, updated_at=?2 WHERE id=?1`,
  ).run(g.id, at);
  // The group never stopped merging: the time the trigger stamped gives way to the first one.
  c.query("UPDATE request_groups SET merging_since=?2 WHERE id=?1").run(g.id, since);
  return true;
}

/** Bring group `g` (working, merging, or waiting with a reason) in line with its Tickets and its merge reason. */
function alignTx(c: Database, g: WaitRow, at: number): boolean {
  // A merging group waits on its merge reason only; its Tickets are past waiting.
  const merging = g.state === "merging" || g.merge_refused_merging !== null;
  const list = merging ? [] : waitingOf(c, g.id);
  // A Ticket's reason first; the merge reason only when no Ticket waits.
  let reason: string | null = null;
  if (list.length > 0) reason = reasonOf(g.code, list);
  else if (g.merge_refused !== null) reason = refusalText(g.code, g.merge_refused);
  if (reason !== null) {
    if (g.state === "waiting_for_person" && g.wait_reason === reason) return false;
    // A merging group keeps the time it entered merging, which leaving merging clears.
    c.query(
      `UPDATE request_groups SET state='waiting_for_person', wait_reason=?2, rev=rev+1, updated_at=?3,
              merge_refused_merging=CASE WHEN state='merging' THEN COALESCE(merging_since, updated_at)
                                         ELSE merge_refused_merging END
        WHERE id=?1`,
    ).run(g.id, reason, at);
    return true;
  }
  if (g.state !== "waiting_for_person") return false;
  if (g.merge_refused_merging !== null) return backToMergingTx(c, g, g.merge_refused_merging, at);
  c.query(
    `UPDATE request_groups SET state='working', wait_reason=NULL, rev=rev+1, updated_at=?2
      WHERE id=?1`,
  ).run(g.id, at);
  return true;
}

/** Align group `groupId` when it is working, merging, or waits with a reason; whether its state changed. */
export function alignWaitTx(c: Database, groupId: string, at: number): boolean {
  const g = c
    .query<WaitRow, [string]>(
      `SELECT ${WAIT_COLS} FROM request_groups WHERE id=?1 AND ${ALIGNED} AND ${freeToChange("id")}`,
    )
    .get(groupId);
  return g !== null && alignTx(c, g, at);
}

/** Clear the merge reason of group `groupId` and align its wait; whether a reason stood. */
export function clearRefusalTx(c: Database, groupId: string, at: number): boolean {
  const had =
    c
      .query(
        `UPDATE request_groups SET ${REFUSAL_CLEARED} WHERE id=?1 AND merge_refused IS NOT NULL`,
      )
      .run(groupId).changes > 0;
  if (!had) return false;
  alignWaitTx(c, groupId, at);
  // A group that left the wait by another way (ended by a person) drops the mark of its phase.
  c.query(
    `UPDATE request_groups SET merge_refused_merging=NULL
      WHERE id=?1 AND merge_refused_merging IS NOT NULL AND state<>'waiting_for_person'`,
  ).run(groupId);
  return true;
}

/**
 * Withdraw the merge reasons not reported again within the expiry, and those
 * whose merge is no longer wanted (the group left work, or its merge state
 * moved on): the columns are cleared and the group's wait aligned. The codes.
 */
export function withdrawRefusalsTx(c: Database, at: number): string[] {
  const gone = c
    .query<{ id: string; code: string }, [number]>(
      `SELECT id, code FROM request_groups WHERE merge_refused IS NOT NULL
          AND (merge_refused_last < ?1 OR merge_state<>'wanted'
               OR state NOT IN ('working','waiting_for_person','merging'))
        ORDER BY seq`,
    )
    .all(at - GROUP_MERGE_REFUSAL_EXPIRY_MS);
  for (const g of gone) clearRefusalTx(c, g.id, at);
  return gone.map((g) => g.code);
}

/** Bring the state of every working or waiting group in line with its Tickets and merge reason; how many changed. */
export function sweepWaits(c: Database, at: number): number {
  let n = withdrawRefusalsTx(c, at).length;
  const groups = c
    .query<WaitRow, []>(
      `SELECT ${WAIT_COLS} FROM request_groups WHERE ${ALIGNED} AND ${freeToChange("id")} ORDER BY seq`,
    )
    .all();
  for (const g of groups) if (alignTx(c, g, at)) n++;
  return n;
}
