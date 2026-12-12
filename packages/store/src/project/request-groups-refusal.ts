/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A refused merge of a group and the sync of its branch (no Rust counterpart).
//
// - Every refusal the Queue reports (`merge_refused`) is counted: the total, and the
//   consecutive ones with the same reason. Each is appended to the group's journal
//   (request-groups-journal.ts) with its reason. At GROUP_MERGE_REFUSALS_MAX refusals of the same reason the group
//   goes to the lead (`waiting_for_person`, the reason in `end_note`), for every reason.
// - The merge is never repeated unchanged: the group's merge is offered only while its
//   head and its base commit differ from those of the last refusal.
// - A refusal as `behind` makes the sync wanted (`sync_state`, with the head and base
//   the group had); the Queue is given a `sync` job until it reports `synced` with a new
//   head, also after a restart of the Queue or of the server, as the state is stored.
// - `synced`: the group goes through the CI again on the new head, whether or not a
//   full test is needed; only `ci_green` on that head returns it to merging.
// The time the group entered merging (`merging_since`) is kept by triggers of the table.

import type { Database } from "bun:sqlite";
import { GROUP_MERGE_REFUSALS_MAX, type groups } from "@hitmeup/proto";
import { journalTx } from "./request-groups-journal.ts";
import { mergingOr, REFUSAL_CLEARED } from "./request-groups-wait.ts";

/** The columns of a group the refusal and sync rules read. */
export interface RefusalRow {
  id: string;
  code: string;
  state: string;
  review_head: string | null;
  merged_at: number | null;
  refusals_total: number;
  refusals_same: number;
  refusal_reason: string | null;
  refusal_head: string | null;
  refusal_base: string | null;
  refusal_seen_base: string | null;
  sync_state: string;
  sync_old_head: string | null;
  sync_base: string | null;
}

/** The SQL columns of `RefusalRow` (after `id, code, state, review_head, merged_at`). */
export const REFUSAL_COLS = `refusals_total, refusals_same, refusal_reason, refusal_head, refusal_base,
  refusal_seen_base, sync_state, sync_old_head, sync_base`;

type Refused = Extract<groups.EndReport, { kind: "merge_refused" }>;

/**
 * Whether the merge of a group is offered: no refusal is kept, or the head or base commit
 * is not that of the last refusal. The base counts as unchanged while it is the one the
 * refusal named or the one the server knew then (the CI watcher may lag behind the Queue and
 * reach the refused base later). A base the server does not know cannot show a change.
 */
export function mergeOffered(g: RefusalRow, base: string | null): boolean {
  if (g.refusal_head === null) return true;
  if (g.refusal_head !== g.review_head) return true;
  return base !== null && base !== g.refusal_base && base !== g.refusal_seen_base;
}

/** The head of repository `repo`'s base branch as the server knows it (the CI watcher's report), or null. */
export function baseHead(c: Database, repo: string): string | null {
  return (
    c
      .query<{ head_sha: string }, [string]>(
        "SELECT head_sha FROM ci_base WHERE repo=?1 COLLATE NOCASE",
      )
      .get(repo)?.head_sha ?? null
  );
}

/** The text that tells the lead why the group stopped. */
function stopNote(r: Refused, count: number): string {
  const detail = r.detail.trim();
  return `The merge was refused ${count} times in a row, reason ${r.reason}${detail === "" ? "" : `: ${detail}`}`;
}

/**
 * Record the refusal `r` of group `g`'s merge, inside the caller's transaction: count it,
 * log it, ask for a sync when behind, and hand the group to the lead at the limit.
 * A refusal of a group that is not merging, or about another head, is stale: false.
 * The refusal keeps the base the Queue names and, apart, `base`, the base head the server
 * knows, so that a change in neither of them is taken for a change by `mergeOffered`.
 */
export function refuseTx(
  c: Database,
  g: RefusalRow,
  r: Refused,
  base: string | null,
  at: number,
): boolean {
  if (g.state !== "merging" || g.merged_at !== null || g.review_head !== r.head) return false;
  const same = g.refusal_reason === r.reason ? g.refusals_same + 1 : 1;
  const total = g.refusals_total + 1;
  const stop = same >= GROUP_MERGE_REFUSALS_MAX;
  c.query(
    `UPDATE request_groups SET refusals_total=?3, refusals_same=?4, refusal_reason=?5,
            refusal_head=?6, refusal_base=?7, refusal_seen_base=?10,
            sync_state=CASE WHEN ?5='behind' THEN 'wanted' ELSE sync_state END,
            sync_old_head=CASE WHEN ?5='behind' THEN ?6 ELSE sync_old_head END,
            sync_base=CASE WHEN ?5='behind' THEN ?7 ELSE sync_base END,
            state=CASE WHEN ?8 THEN 'waiting_for_person' ELSE state END,
            end_note=CASE WHEN ?8 THEN ?9 ELSE end_note END,
            rev=rev+1, updated_at=?2
      WHERE id=?1`,
  ).run(g.id, at, total, same, r.reason, r.head, r.base_sha, stop ? 1 : 0, stopNote(r, same), base);
  journalTx(
    c,
    g.id,
    "merge_refused",
    r.reason,
    {
      group: g.code,
      reason: r.reason,
      detail: r.detail,
      head: r.head,
      base_sha: r.base_sha,
      total,
      same,
      stopped: stop,
    },
    at,
  );
  return true;
}

/**
 * The Queue reports group `g` brought up to date, at `head`: the group goes through the CI
 * again (state `full_test`, `ci_green_at` cleared, the review kept and moved to the new head,
 * the sync done). A merging group that waits only because the worker lane does not take its
 * merge Run is still merging: the sync withdraws that reason and its wait
 * (request-groups-wait.ts). A group that is not merging, or whose head is `head` already,
 * changes nothing.
 */
export function syncedTx(c: Database, g: RefusalRow, head: string, at: number): boolean {
  if (g.merged_at !== null || g.review_head === head) return false;
  const merging =
    g.state === "merging" ||
    c
      .query(`SELECT 1 FROM request_groups WHERE id=?1 AND ${mergingOr("request_groups")}`)
      .get(g.id) !== null;
  if (!merging) return false;
  c.query(
    `UPDATE request_groups SET state='full_test', review_head=?3, ci_green_at=NULL,
            sync_state='idle', sync_old_head=NULL, sync_base=NULL, wait_reason=NULL,
            ${REFUSAL_CLEARED}, merge_refused_merging=NULL, rev=rev+1, updated_at=?2
      WHERE id=?1`,
  ).run(g.id, at, head);
  return true;
}
