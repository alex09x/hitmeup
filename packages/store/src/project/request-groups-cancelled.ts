/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A working group whose Requests are all cancelled (one at least, and no open
// fix of a Ticket) has nothing to merge: it ends `done` with the note below.
// A group that waits only on its merge reason counts as working; the reason is cleared.
// When it has no PR, its branch is deleted from the remote by the Queue
// (`delete_branch`, reported as `branch_deleted`); with a PR nothing is deleted.

import type { Database } from "bun:sqlite";
import { event } from "./events.ts";
import { freeToChange, MERGED_INTO } from "./request-groups-consolidation.ts";
import { REFUSAL_CLEARED, workingOr } from "./request-groups-wait.ts";

/** The end note of a group whose Requests were all cancelled. */
export const ALL_CANCELLED_NOTE = "all Requests cancelled";

/** Close the working groups whose Requests are all cancelled; how many were closed. */
export function closeCancelledTx(c: Database, at: number): number {
  const ids = c
    .query<{ id: string }, []>(
      `SELECT g.id FROM request_groups g WHERE ${workingOr("g")}
          AND ${freeToChange("g.id")}
          AND EXISTS (SELECT 1 FROM request_group_items i WHERE i.group_id=g.id)
          AND NOT EXISTS (SELECT 1 FROM request_group_items i JOIN work_requests r ON r.id=i.request_id
                           WHERE i.group_id=g.id AND r.state<>'cancelled')
          AND NOT EXISTS (SELECT 1 FROM request_group_fixes f WHERE f.group_id=g.id AND f.landed_at IS NULL)
        ORDER BY g.seq`,
    )
    .all();
  for (const { id } of ids) {
    c.query(
      `UPDATE request_groups SET state='done', end_note=?3, wait_reason=NULL, ${REFUSAL_CLEARED},
              rev=rev+1, updated_at=?2 WHERE id=?1`,
    ).run(id, at, ALL_CANCELLED_NOTE);
    event(
      c,
      "work.group",
      id,
      null,
      JSON.stringify({ group: id, note: ALL_CANCELLED_NOTE, state: "done" }),
      at,
    );
  }
  return ids.length;
}

/**
 * Done groups with a branch, no PR, and no report that the branch is gone: the
 * all-cancelled ones, and the source of a group merge whose branch was made (its
 * work has landed in the target).
 */
export function branchesToDelete(c: Database): { code: string; branch: string; id: string }[] {
  return c
    .query<{ code: string; branch: string; id: string }, [string, string]>(
      `SELECT id, code, branch FROM request_groups
        WHERE state='done' AND branch IS NOT NULL AND pr_number IS NULL
          AND merged_at IS NULL AND branch_deleted_at IS NULL
          AND (end_note=?1 OR (end_note LIKE ?2 AND branch_made_at IS NOT NULL))
        ORDER BY seq`,
    )
    .all(ALL_CANCELLED_NOTE, `${MERGED_INTO}%`);
}
