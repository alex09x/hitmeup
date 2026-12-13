/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The base does not merge into the branch of a group (no Rust counterpart).
// The Queue reports it as a manual red with the conflicting paths. The Ticket
// is taken out of the Queue and waits for the lead (`waits='lead'`, state
// `accepted`, its acceptance kept), and a group merge Run is wanted
// (request-groups-merge.ts); no Request is opened. The same conflict reported
// again changes nothing. While the merge has failed, the note is the manual
// one. A clean sync of the branch (the Queue reports it 0 behind the base
// head the server knows, see request-groups-branch.ts) or a person's resume
// on such a measurement (request-groups-resume.ts) ends the wait: the Ticket
// is admitted again.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";
import type { Entry } from "./queue.ts";
import type { Applied } from "./queue-finish.ts";
import { groupIdOfTx } from "./request-groups.ts";
import {
  CONFLICT_NOTE,
  conflictNoteTx,
  mergeResetTx,
  mergeWantedTx,
} from "./request-groups-merge.ts";
import type { By, Ticket } from "./work.ts";
import { coordinatorCandidates, coordinatorFrom } from "./work-shape.ts";

export { CONFLICT_NOTE };

/** The Coordinators (the lead) who may work in chat `chat`: a line about the group is addressed to them. */
export function groupLeads(db: ProjectDb, chat: string): string[] {
  return read(db, (c) =>
    coordinatorCandidates(c).filter((a) => coordinatorFrom(db, c, [a], chat, null)),
  );
}

/** Take entry `q` out of the Queue; Ticket `t` waits for the lead; a merge Run of its group is wanted. */
export function groupConflictTx(
  c: Database,
  q: Entry,
  t: Ticket,
  why: string,
  facts: string | null,
  group: { branch: string; paths: string[] },
  by: By,
): Applied {
  const groupId = groupIdOfTx(c, t.request_id);
  const state =
    groupId === null
      ? null
      : mergeWantedTx(
          c,
          groupId,
          { branch: group.branch, base: q.branch, paths: group.paths },
          by.now,
        );
  const note = conflictNoteTx(c, groupId, why);
  c.query(
    "UPDATE work_queue SET phase='retired',lease_until=NULL,checks=coalesce(?2,checks) WHERE id=?1",
  ).run(q.id, facts);
  c.query(
    `UPDATE work_tickets SET state='accepted',waits='lead',holder=NULL,note=?2,rev=rev+1,
            updated_at=?3, failed_runs=0 WHERE id=?1`,
  ).run(t.id, note, by.now);
  let then = "";
  if (state === "failed") then = ` ${note.slice(CONFLICT_NOTE.length)}`;
  else if (state !== null) then = " A merge Run brings the base into the group branch.";
  return ["accepted", "retired", `The group branch conflicts with the base. ${why}${then}`];
}

/** SQL: group `t` (a table name or alias) has a Ticket that waits for the lead on its conflict; binds `?n` to CONFLICT_NOTE. */
export const conflictWaitsSql = (t: string, n: number) =>
  `EXISTS (SELECT 1 FROM request_group_items ci JOIN work_tickets ct ON ct.request_id=ci.request_id
            WHERE ci.group_id=${t}.id AND ct.state='accepted' AND ct.waits='lead'
              AND substr(ct.note,1,length(?${n}))=?${n})`;

/** What bringing a group up to date changed. */
export interface UpToDate {
  /** The conflict Tickets that went back to waiting for admission. */
  freed: number;
  /** Whether the group's merge state, attempts or reason were reset. */
  reset: boolean;
  /** Whether the group left `waiting_for_person`. */
  left: boolean;
}

const stateOf = (c: Database, id: string) =>
  c.query<{ state: string }, [string]>("SELECT state FROM request_groups WHERE id=?1").get(id)
    ?.state;

/**
 * The branch of group `groupId` was measured 0 behind the current base head: its merge state
 * and reason reset, so a wait on the reason is lifted and the group goes on in the phase it
 * stood in (working, or merging), and its conflict Tickets go back to the Queue.
 */
export function upToDateTx(c: Database, groupId: string, at: number): UpToDate {
  const waited = stateOf(c, groupId) === "waiting_for_person";
  const reset = mergeResetTx(c, groupId, at);
  const freed = groupConflictClearedTx(c, groupId, at);
  return { freed, reset, left: waited && stateOf(c, groupId) !== "waiting_for_person" };
}

/**
 * The group `groupId` was brought up to date: its Tickets that wait for the lead after a conflict
 * go back to waiting for admission to the Queue. How many.
 */
export function groupConflictClearedTx(c: Database, groupId: string, at: number): number {
  return c
    .query(
      `UPDATE work_tickets SET waits=NULL, note=NULL, rev=rev+1, updated_at=?2
        WHERE state='accepted' AND waits='lead' AND substr(note,1,length(?3))=?3
          AND request_id IN (SELECT request_id FROM request_group_items WHERE group_id=?1)`,
    )
    .run(groupId, at, CONFLICT_NOTE).changes;
}
