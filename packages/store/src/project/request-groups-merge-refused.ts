/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Why the worker lane does not take a group's wanted merge Run (no Rust
// counterpart). The lane reports the reason on every check while it stands,
// so a report is a heartbeat:
// - a report naming the current attempt sets the reason; the same reason
//   again only refreshes its last-reported time; another reason replaces it
//   and restarts its first-reported time and the lead's mark; a report of
//   another attempt, or on a merge not wanted, writes nothing;
// - the group waits for a person with the reason as its `wait_reason`, unless
//   a Ticket's reason stands: then the reason is kept in its own columns and
//   shown once the Ticket's wait ends; a merging group (its sync wanted) waits
//   too and merges on after (request-groups-wait.ts);
// - a reason not reported again within GROUP_MERGE_REFUSAL_EXPIRY_MS is
//   withdrawn, and a claim, a result or a merge no longer wanted clears it
//   (request-groups-wait.ts, request-groups-merge.ts);
// - a reason that stood for GROUP_MERGE_REFUSAL_LEAD_DELAY_MS is told to the
//   lead once; a reason withdrawn and reported again counts from zero.

import {
  GROUP_MERGE_REFUSAL_EXPIRY_MS,
  GROUP_MERGE_REFUSAL_LEAD_DELAY_MS,
  type GroupMergeRefused,
} from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { MADE, OPEN } from "./request-groups-merge.ts";
import type { MergeState } from "./request-groups-merge-types.ts";
import { alignWaitTx } from "./request-groups-wait.ts";
import type { Post } from "./work.ts";
import { lineTx } from "./work-run-end.ts";

/** What a report did: `applied` when it named the current attempt, `changed` when the group's reason or wait moved. */
export interface RefusedApplied {
  applied: boolean;
  changed: boolean;
  state: MergeState;
}

/**
 * SQL: a group whose wanted merge may be refused: one the merge Run serves
 * (OPEN), or a working group that waits on a Ticket (whose reason stays shown
 * while the merge reason is kept in its own columns).
 */
const REFUSABLE = `(${OPEN} OR (state='waiting_for_person' AND wait_reason IS NOT NULL
  AND merge_refused_merging IS NULL))`;

/**
 * The worker lane reports why it does not take group `code`'s merge. A report
 * that does not name the current attempt of a wanted merge writes nothing.
 * null: no such group.
 */
export function mergeRefused(
  db: ProjectDb,
  code: string,
  report: GroupMergeRefused,
): RefusedApplied | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const at = now(db);
      const g = tx
        .query<
          {
            id: string;
            merge_state: MergeState;
            merge_attempts: number;
            merge_refused: string | null;
            merge_refused_last: number | null;
            open: number;
          },
          [string]
        >(
          `SELECT id, merge_state, merge_attempts, merge_refused, merge_refused_last,
                  (${REFUSABLE} AND ${MADE}) AS open
             FROM request_groups WHERE code=?1 COLLATE NOCASE`,
        )
        .get(code);
      if (g === null) return null;
      const current =
        g.merge_state === "wanted" && g.open === 1 && report.attempt === g.merge_attempts + 1;
      if (!current) return { applied: false, changed: false, state: g.merge_state };
      // A reason whose last report is older than the expiry was withdrawn, swept or not:
      // reported again, it counts from zero.
      const alive =
        g.merge_refused_last !== null && g.merge_refused_last >= at - GROUP_MERGE_REFUSAL_EXPIRY_MS;
      const same = alive && g.merge_refused === report.reason;
      if (same) {
        tx.query("UPDATE request_groups SET merge_refused_last=?2 WHERE id=?1").run(g.id, at);
      } else {
        tx.query(
          `UPDATE request_groups SET merge_refused=?2, merge_refused_first=?3, merge_refused_last=?3,
                  merge_refused_told=0 WHERE id=?1`,
        ).run(g.id, report.reason, at);
      }
      const aligned = alignWaitTx(tx, g.id, at);
      return { applied: true, changed: !same || aligned, state: g.merge_state };
    }),
  );
}

/** A merge reason that stood for the lead delay and is not told yet: the group, its chat and the reason. */
export interface RefusalTell {
  code: string;
  chat_id: string;
  reason: string;
}

/** The text that tells the lead of `t`. */
export const refusalLine = (t: { code: string; reason: string }): string =>
  `Group ${t.code}: its merge Run has not been taken for ${GROUP_MERGE_REFUSAL_LEAD_DELAY_MS / 60_000} minutes: ${t.reason}`;

/** SQL: a reason of `request_groups` due to be told at ?1 (unix ms). */
const DUE = `merge_refused IS NOT NULL AND merge_refused_told=0 AND merge_state='wanted'
  AND merge_refused_first <= ?1 - ${GROUP_MERGE_REFUSAL_LEAD_DELAY_MS}
  AND merge_refused_last >= ?1 - ${GROUP_MERGE_REFUSAL_EXPIRY_MS}`;

/** The merge reasons of the project due to be told to the lead now, in group order. */
export function refusalTells(db: ProjectDb): RefusalTell[] {
  const at = now(db);
  return read(db, (c) =>
    c
      .query<{ code: string; chat_id: string | null; reason: string }, [number]>(
        `SELECT g.code AS code, g.merge_refused AS reason,
                (SELECT r.chat_id FROM request_group_items i JOIN work_requests r ON r.id=i.request_id
                  WHERE i.group_id=g.id ORDER BY i.position LIMIT 1) AS chat_id
           FROM request_groups g WHERE ${DUE} ORDER BY g.seq`,
      )
      .all(at)
      .flatMap((t) => (t.chat_id === null ? [] : [{ ...t, chat_id: t.chat_id }])),
  );
}

/**
 * Write `post`, the line that tells the lead group `code`'s merge is not
 * taken for `reason`, unless it is no longer due (told already, withdrawn or
 * replaced): its id, or null (also when refused and left for a later call).
 */
export function refusalTold(
  db: ProjectDb,
  code: string,
  reason: string,
  post: Post,
  max: number,
): string | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const due = tx
        .query<{ id: string }, [number, string, string]>(
          `SELECT id FROM request_groups WHERE ${DUE} AND code=?2 COLLATE NOCASE AND merge_refused=?3`,
        )
        .get(now(db), code, reason);
      if (due === null) return null;
      const id = lineTx(db, tx, post, null, max);
      if (id !== null)
        tx.query("UPDATE request_groups SET merge_refused_told=1 WHERE id=?1").run(due.id);
      return id;
    }),
  );
}
