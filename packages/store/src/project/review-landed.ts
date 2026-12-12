/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The landing of a candidate that group review sent back from Done and a fix
// round returned unchanged (no Rust counterpart). Its result ref may be gone,
// so its review reads the change as it landed: the Queue keeps each landing
// as its queue entry (work_queue: the candidate, the group branch, the commit
// it put on the branch and the tip it landed on), and the send-back keeps the
// group review's note and, when they are one landing's own, the files that
// landing touched with that landing's commit.

import type { Database } from "bun:sqlite";
import { LANDED_PATHS_MAX } from "@hitmeup/proto";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";

/**
 * The files of the one landing of Ticket `ticket` on the branch of group
 * `group`, from `files` (what the Queue's group report lists for the Ticket:
 * the union over all its landings, cut at LANDED_PATHS_MAX), with the landing
 * commit they belong to. Null when they are not exactly one landing's: the
 * Ticket is not listed, landed more than once with a recorded commit, or its
 * list may have been cut.
 */
export function landingPathsTx(
  c: Database,
  group: string,
  ticket: string,
  files: string[] | undefined,
): { paths: string[]; head: string } | null {
  if (files === undefined || files.length >= LANDED_PATHS_MAX) return null;
  const rows = c
    .query<{ head: string }, [string, string]>(
      `SELECT q.head_sha AS head FROM work_queue q JOIN work_tickets t ON t.id=q.ticket_id
         JOIN request_group_items i ON i.request_id=t.request_id
        WHERE i.group_id=?1 AND q.ticket_id=?2 AND q.group_branch IS NOT NULL AND q.phase='done'
          AND q.old_sha IS NOT NULL AND q.head_sha IS NOT NULL`,
    )
    .all(group, ticket);
  const only = rows.length === 1 ? rows[0] : undefined;
  return only === undefined ? null : { paths: files, head: only.head };
}

/** What a review of an unchanged returned candidate is told of its landing. */
export interface LandedRecord {
  /** The group review's send-back note, as it was written. */
  note: string;
  /** The commit the Queue put on the group branch; null when the landing left none. */
  head: string | null;
  /** The branch tip that commit landed on: `parent..head` is the Ticket's change. */
  parent: string | null;
  /** The files the landing touched, when the Queue reported them. */
  paths?: string[];
}

const paths = (raw: string | null): string[] | undefined => {
  if (raw === null) return undefined;
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) && v.every((p) => typeof p === "string") ? v : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The landing of candidate `candidate` of Ticket `ticket` on group branch
 * `branch`, when group review sent the Ticket back from Done (a send-back
 * that is still open) and the candidate was made before that send-back: the
 * candidate is the one that landed, returned unchanged. Null for any other
 * candidate. The landing commit and its parent are the Queue's newest Done
 * entry of that candidate on that branch; null when there is none (a landing
 * that found the candidate already in the branch records no commit).
 */
export function landedCandidate(
  db: ProjectDb,
  ticket: string,
  candidate: string,
  branch: string,
): LandedRecord | null {
  return read(db, (c) => {
    const fix = c
      .query<{ why: string; paths: string | null; paths_head: string | null }, [string, string]>(
        `SELECT f.why AS why, f.paths AS paths, f.paths_head AS paths_head FROM request_group_fixes f
           JOIN work_runs r ON r.id=?2 AND r.ticket_id=?1
          WHERE f.ticket_id=?1 AND f.landed_at IS NULL
            AND EXISTS(SELECT 1 FROM work_log l WHERE l.item_kind='ticket' AND l.item_id=?1
                         AND l.op='group_fix' AND l.to_state='ready' AND r.ticket_rev < l.rev)
          ORDER BY f.id DESC LIMIT 1`,
      )
      .get(ticket, candidate);
    if (fix === null) return null;
    const q = c
      .query<{ old: string | null; head: string | null }, [string, string, string]>(
        `SELECT q.old_sha AS old, q.head_sha AS head FROM work_queue q
           JOIN work_tickets t ON t.id=q.ticket_id JOIN request_group_items i ON i.request_id=t.request_id
           JOIN request_groups g ON g.id=i.group_id
          WHERE q.ticket_id=?1 AND q.candidate_id=?2 AND g.branch=?3 AND q.group_branch IS NOT NULL AND q.phase='done'
          ORDER BY q.id DESC LIMIT 1`,
      )
      .get(ticket, candidate, branch);
    const exact = q !== null && q.old !== null && q.head !== null;
    // Only the files of this very landing: those of another landing would not match its range.
    const files = exact && fix.paths_head === q.head ? paths(fix.paths) : undefined;
    return {
      note: fix.why,
      head: exact ? q.head : null,
      parent: exact ? q.old : null,
      ...(files === undefined ? {} : { paths: files }),
    };
  });
}
