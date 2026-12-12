/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import type { Database } from "bun:sqlite";
import { event } from "./events.ts";
import { groupTx, type RequestGroup } from "./request-groups.ts";
import { journalTx } from "./request-groups-journal.ts";
import { REFUSAL_CLEARED } from "./request-groups-wait.ts";
import { touchTx, withinMaxTx } from "./request-groups-write.ts";
import { rule } from "./work-sender.ts";

interface Consolidation {
  target_id: string;
  source_id: string;
  started_by: string;
}

/** The start of the end note of a group merged into another one. */
export const MERGED_INTO = "Merged into ";

export const consolidationOf = (c: Database, group: string): Consolidation | null =>
  c
    .query<Consolidation, [string]>(
      "SELECT * FROM request_group_consolidations WHERE target_id=?1 OR source_id=?1",
    )
    .get(group);

export const freeToChange = (id: string) =>
  `NOT EXISTS (SELECT 1 FROM request_group_consolidations m WHERE m.source_id=${id} OR m.target_id=${id})`;

export function requireFreeGroupTx(c: Database, group: RequestGroup): void {
  if (consolidationOf(c, group.id) !== null) {
    throw rule(`Group ${group.code} already has a group merge pending.`);
  }
}

/** The Queue may need to make the target branch before a worker can claim the merge. */
export function consolidationBranches(c: Database, target: string) {
  return c
    .query<{ branch: string; base: string }, [string]>(
      `SELECT t.branch, s.branch AS base FROM request_group_consolidations m
       JOIN request_groups t ON t.id=m.target_id JOIN request_groups s ON s.id=m.source_id
      WHERE m.target_id=?1 AND t.branch_made_at IS NOT NULL`,
    )
    .get(target);
}

export function transferGroupTx(
  c: Database,
  source: RequestGroup,
  target: RequestGroup,
  by: string,
  at: number,
): void {
  c.query(
    `UPDATE request_group_items SET group_id=?2,
        position=position+COALESCE((SELECT MAX(position) FROM request_group_items WHERE group_id=?2), 0)
      WHERE group_id=?1`,
  ).run(source.id, target.id);
  c.query("UPDATE request_group_fixes SET group_id=?2 WHERE group_id=?1 AND landed_at IS NULL").run(
    source.id,
    target.id,
  );
  c.query(
    `UPDATE request_groups AS target SET pending_reopen_refusal=
            COALESCE(target.pending_reopen_refusal || ' ', '') || source.pending_reopen_refusal
       FROM request_groups AS source
      WHERE source.id=?1 AND target.id=?2 AND source.pending_reopen_refusal IS NOT NULL`,
  ).run(source.id, target.id);
  touchTx(c, target.id, at);
  const note = `${MERGED_INTO}${target.code}.`;
  c.query(
    `UPDATE request_groups SET state='done', end_note=?3, wait_reason=NULL, pending_reopen_refusal=NULL, ${REFUSAL_CLEARED},
            rev=rev+1, updated_at=?2 WHERE id=?1`,
  ).run(source.id, at, note);
  const facts = {
    source: source.code,
    target: target.code,
    by,
    requests: source.requests.map((r) => r.code),
  };
  journalTx(c, source.id, "group_merged", null, facts, at);
  journalTx(c, target.id, "group_merged", null, facts, at);
  event(
    c,
    "work.group",
    source.id,
    null,
    JSON.stringify({ group: source.id, note, state: "done" }),
    at,
  );
  event(c, "work.group", target.id, null, JSON.stringify({ group: target.id, ...facts }), at);
}

/** Commit membership and closure in the same transaction as the successful landing. */
export function consolidatedTx(c: Database, targetId: string, at: number): void {
  const pending = consolidationOf(c, targetId);
  if (pending?.target_id !== targetId) return;
  const source = groupTx(c, pending.source_id);
  const target = groupTx(c, targetId);
  if (source === null || target === null) throw new Error("A pending merge lost a group.");
  // A Request may have joined the target before the merge was held; the limit holds at landing.
  withinMaxTx(c, target.code, source.requests.length + target.requests.length);
  transferGroupTx(c, source, target, pending.started_by, at);
  c.query("DELETE FROM request_group_consolidations WHERE target_id=?1").run(targetId);
}
