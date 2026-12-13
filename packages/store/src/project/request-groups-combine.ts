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
import { groups } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { event } from "./events.ts";
import { now, type ProjectDb } from "./index.ts";
import { groupTx, type RequestGroup } from "./request-groups.ts";
import { groupRepoTx } from "./request-groups-branch.ts";
import {
  consolidationOf,
  requireFreeGroupTx,
  transferGroupTx,
} from "./request-groups-consolidation.ts";
import { mergeResetTx, mergeWantedTx } from "./request-groups-merge.ts";
import { withinMaxTx } from "./request-groups-write.ts";
import { rule } from "./work-sender.ts";
import { ROLE } from "./work-shape.ts";

/** `by` is, now, a person who owns or administers the project, or the lead agent. */
export function authorizedTx(c: Database, by: string): void {
  const allowed = c
    .query(
      `SELECT 1 FROM principals p WHERE p.id=?1 AND p.removed_at IS NULL AND p.paused_at IS NULL
      AND ((p.kind='human' AND p.role IN ('owner','admin'))
        OR (p.kind='agent' AND EXISTS (SELECT 1 FROM functional_roles f WHERE f.principal_id=p.id AND f.role=?2)))`,
    )
    .get(by, ROLE);
  if (allowed === null) throw new StoreError({ kind: "forbidden" });
}

function openGroup(c: Database, key: string): RequestGroup {
  const g = groupTx(c, key);
  if (g === null) throw rule(`There is no group ${key}.`);
  if (g.state !== "proposed" && g.state !== "approved" && g.state !== "working") {
    throw rule(`Group ${g.code} cannot be merged in state ${g.state}.`);
  }
  return g;
}

export interface GroupConsolidation {
  status: "merged" | "pending";
  source: RequestGroup;
  target: RequestGroup;
}

/**
 * Drop the pending group merge of group `key` (source or target): both groups are
 * free again and the target's merge state is reset. Refused while the merge Run
 * is running or its result waits to land. Returns the target and the source.
 */
export function cancelGroupMerge(
  db: ProjectDb,
  key: string,
  by: string,
): { source: RequestGroup; target: RequestGroup } {
  return write(db, (c) =>
    immediate(c, (tx) => {
      authorizedTx(tx, by);
      const g = groupTx(tx, key);
      if (g === null) throw rule(`There is no group ${key}.`);
      const pending = consolidationOf(tx, g.id);
      if (pending === null) throw rule(`Group ${g.code} has no group merge pending.`);
      const target = groupTx(tx, pending.target_id) as RequestGroup;
      if (target.merge_state === "running" || target.merge_state === "ready") {
        throw rule("Wait for the merge Run to finish before cancelling the group merge.");
      }
      const at = now(db);
      tx.query("DELETE FROM request_group_consolidations WHERE target_id=?1").run(target.id);
      mergeResetTx(tx, target.id, at);
      const source = groupTx(tx, pending.source_id) as RequestGroup;
      const facts = { source: source.code, target: target.code, by };
      const body = JSON.stringify({ merge_cancelled: true, ...facts });
      event(tx, "work.group", target.id, null, body, at);
      event(tx, "work.group", source.id, null, body, at);
      return { source, target: groupTx(tx, target.id) as RequestGroup };
    }),
  );
}

/** Merge source into target, waiting for a merge Run when source has a made branch. */
export function mergeGroups(
  db: ProjectDb,
  from: string,
  to: string,
  by: string,
): GroupConsolidation {
  return write(db, (c) =>
    immediate(c, (tx) => {
      authorizedTx(tx, by);
      const source = openGroup(tx, from);
      const target = openGroup(tx, to);
      if (source.id === target.id) throw rule("A group cannot be merged into itself.");
      const result = (status: GroupConsolidation["status"]) => ({
        status,
        source: groupTx(tx, source.id) as RequestGroup,
        target: groupTx(tx, target.id) as RequestGroup,
      });
      const at = now(db);
      const pending = consolidationOf(tx, source.id);
      if (pending?.source_id === source.id && pending.target_id === target.id) {
        if (target.merge_state === "failed") {
          tx.query(`UPDATE request_groups SET merge_state='wanted', merge_attempts=0,
          merge_why=NULL, merge_note=NULL, merge_tell=0, merge_at=?2 WHERE id=?1`).run(
            target.id,
            at,
          );
        }
        return result("pending");
      }
      requireFreeGroupTx(tx, source);
      requireFreeGroupTx(tx, target);
      withinMaxTx(tx, target.code, source.requests.length + target.requests.length);
      const sourceRepo = groupRepoTx(tx, source.id);
      const targetRepo = groupRepoTx(tx, target.id);
      if (sourceRepo !== null && sourceRepo.toLowerCase() !== targetRepo?.toLowerCase()) {
        throw rule("Groups must belong to the same repository to merge.");
      }
      const inQueue = tx
        .query(
          `SELECT 1 FROM work_queue q JOIN work_tickets t ON t.id=q.ticket_id
         JOIN request_group_items i ON i.request_id=t.request_id
        WHERE i.group_id IN (?1, ?2) AND q.phase NOT IN ('done','retired') LIMIT 1`,
        )
        .get(source.id, target.id);
      if (inQueue !== null)
        throw rule("Wait for the groups' queued Tickets to settle before merging.");
      const made = tx
        .query<{ branch: string }, [string]>(
          "SELECT branch FROM request_groups WHERE id=?1 AND branch_made_at IS NOT NULL AND branch IS NOT NULL",
        )
        .get(source.id);
      if (made === null) {
        transferGroupTx(tx, source, target, by, at);
        return result("merged");
      }
      if (sourceRepo === null) throw rule(`Group ${source.code} has no repository binding.`);
      if (source.merge_state !== "idle" || target.merge_state !== "idle") {
        throw rule("Wait for the groups' existing merge Runs to settle before merging.");
      }
      tx.query("INSERT INTO request_group_consolidations VALUES (?1, ?2, ?3)").run(
        target.id,
        source.id,
        by,
      );
      mergeWantedTx(
        tx,
        target.id,
        { branch: groups.branchOf(target.code), base: made.branch, paths: [] },
        at,
      );
      return result("pending");
    }),
  );
}
