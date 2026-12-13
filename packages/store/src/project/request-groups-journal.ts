/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The journal of a Request group (no Rust counterpart): what happened to the group, in order.
// A refused merge is an entry with its reason; a person's resume and the release of a waiting
// group by a fresh measurement of its branch are entries too (request-groups-resume.ts). The log of a shared chat group (group-log.ts)
// is what linked projects replicate and takes message and directory entries only; a group with
// board work is never shared, so the group's own events live here, one row per entry with the
// next `seq` of the group, written in the transaction of the change they describe.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";

/** One entry of a group's journal. */
export interface JournalEntry {
  seq: number;
  kind: string;
  /** The reason the entry names (`behind`, `conflict`, `other`), or null. */
  reason: string | null;
  /** JSON of the entry's facts. */
  body: string;
  at: number;
}

/** What an entry records. */
export type JournalKind = "merge_refused" | "group_merged" | "group_resumed" | "group_released";

/** Append an entry to group `groupId`'s journal, inside the caller's transaction; its seq. */
export function journalTx(
  c: Database,
  groupId: string,
  kind: JournalKind,
  reason: string | null,
  body: unknown,
  at: number,
): number {
  const row = c
    .query<{ seq: number }, [string, string, string | null, string, number]>(
      `INSERT INTO request_group_journal(group_id, seq, kind, reason, body, at)
         SELECT ?1, COALESCE(MAX(seq), 0) + 1, ?2, ?3, ?4, ?5
           FROM request_group_journal WHERE group_id=?1
       RETURNING seq`,
    )
    .get(groupId, kind, reason, JSON.stringify(body), at);
  return row?.seq ?? 0;
}

/** The journal of the group with id `groupId`, oldest entry first. */
export function groupJournal(db: ProjectDb, groupId: string): JournalEntry[] {
  return read(db, (c) =>
    c
      .query<JournalEntry, [string]>(
        "SELECT seq, kind, reason, body, at FROM request_group_journal WHERE group_id=?1 ORDER BY seq",
      )
      .all(groupId),
  );
}
