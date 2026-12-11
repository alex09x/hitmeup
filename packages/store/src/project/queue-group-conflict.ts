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
// `accepted`, its acceptance kept), and one Request to fix the group branch is
// opened for the lead; the same conflict reported again opens no second one.
// A clean sync of the branch (the Queue reports it 0 behind the base, see
// request-groups-branch.ts) ends the wait: the Ticket is admitted again.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";
import type { Entry } from "./queue.ts";
import type { Applied } from "./queue-finish.ts";
import type { By, Post, Ticket } from "./work.ts";
import { type NewRequest, newRequestTx } from "./work-requests.ts";
import { coordinatorCandidates, coordinatorFrom } from "./work-shape.ts";

/** The Request the server made ready for a group conflict: used only when none is open for it. */
export interface GroupFix {
  /** The code of the group (`g1`): its open fix Request is found by it. */
  group: string;
  request: NewRequest;
  post: Post;
}

/** What every title of a fix Request of group `code` starts with: one open Request per group. */
export const fixPrefix = (code: string): string => `Fix group branch ${code}:`;

/** The note a Ticket gets while it waits on a group-branch conflict; only such waits end with the sync. */
export const CONFLICT_NOTE = "Waits for the lead on the group branch: ";

/** Whether a fix Request of group `code` is open (not done, not cancelled). */
const open = (c: Database, code: string): boolean => {
  const prefix = fixPrefix(code);
  return (
    c
      .query(
        "SELECT 1 FROM work_requests WHERE substr(title,1,length(?1))=?1 AND state NOT IN ('done','cancelled')",
      )
      .get(prefix) !== null
  );
};

/** The Coordinators (the lead) who may work in chat `chat`: the fix Request is addressed to them. */
export function groupLeads(db: ProjectDb, chat: string): string[] {
  return read(db, (c) =>
    coordinatorCandidates(c).filter((a) => coordinatorFrom(db, c, [a], chat, null)),
  );
}

/** Take entry `q` out of the Queue; Ticket `t` waits for the lead; open the fix Request unless one is open. */
export function groupConflictTx(
  db: ProjectDb,
  c: Database,
  q: Entry,
  t: Ticket,
  why: string,
  facts: string | null,
  fix: GroupFix | null,
  by: By,
): Applied {
  const note = `${CONFLICT_NOTE}${why}`.slice(0, 1_000);
  c.query(
    "UPDATE work_queue SET phase='retired',lease_until=NULL,checks=coalesce(?2,checks) WHERE id=?1",
  ).run(q.id, facts);
  c.query(
    `UPDATE work_tickets SET state='accepted',waits='lead',holder=NULL,note=?2,rev=rev+1,
            updated_at=?3, failed_runs=0 WHERE id=?1`,
  ).run(t.id, note, by.now);
  let opened = "";
  if (fix !== null && !open(c, fix.group)) {
    newRequestTx(db, c, fix.request, by, fix.post, `group branch conflict of ${t.id}`);
    opened = ` Request ${fix.request.code} asks the lead to fix the group branch.`;
  }
  return ["accepted", "retired", `The group branch conflicts with the base. ${why}${opened}`];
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
