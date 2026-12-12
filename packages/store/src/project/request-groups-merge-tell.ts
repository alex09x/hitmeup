/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The one line that tells the lead a group's merge Run turned failed (no Rust
// counterpart). The turn to failed sets `merge_tell` in its own transaction
// (request-groups-merge.ts); the line is written later by whichever caller of
// the merge routes comes next, and `merge_tell` is cleared with it, so the
// lead is told once whoever reported the failure. A line that is refused (the
// sender's rate, a full inbox) is tried again on a later call.

import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import type { Post } from "./work.ts";
import { lineTx } from "./work-run-end.ts";

/** A failed merge whose lead has not been told yet: the group, its chat and the manual text. */
export interface MergeTell {
  code: string;
  chat_id: string;
  note: string;
}

/** The failed merges of the project whose lead is still to be told, in group order. */
export function mergeTells(db: ProjectDb): MergeTell[] {
  return read(db, (c) =>
    c
      .query<{ code: string; chat_id: string | null; note: string }, []>(
        `SELECT g.code AS code, g.merge_note AS note,
                (SELECT r.chat_id FROM request_group_items i JOIN work_requests r ON r.id=i.request_id
                  WHERE i.group_id=g.id ORDER BY i.position LIMIT 1) AS chat_id
           FROM request_groups g
          WHERE g.merge_tell=1 AND g.merge_state='failed' AND g.merge_note IS NOT NULL
          ORDER BY g.seq`,
      )
      .all()
      .flatMap((t) => (t.chat_id === null ? [] : [{ ...t, chat_id: t.chat_id }])),
  );
}

/**
 * Write `post`, the line that tells the lead group `code`'s merge turned
 * failed, unless it was told already: its id, or null (told already, no
 * longer failed, or refused and left for a later call).
 */
export function mergeTold(db: ProjectDb, code: string, post: Post, max: number): string | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const due = tx
        .query<{ id: string }, [string]>(
          `SELECT id FROM request_groups
            WHERE code=?1 COLLATE NOCASE AND merge_tell=1 AND merge_state='failed'`,
        )
        .get(code);
      if (due === null) return null;
      const id = lineTx(db, tx, post, null, max);
      if (id !== null) tx.query("UPDATE request_groups SET merge_tell=0 WHERE id=?1").run(due.id);
      return id;
    }),
  );
}
