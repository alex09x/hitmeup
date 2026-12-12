/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker merges a conflicting base or a source group into the target
// branch. The Queue lands the result by fast-forward only.
//   idle ─conflict→ wanted ─claim→ running ─ok→ ready ─landed→ idle
//                     ↑  stale (no attempt counted, no cap) ─────┘
// A failed Run, a lease that ran out (plus a grace) and a refused landing
// each count one attempt. A failed consolidation can be retried by repeating
// the merge request. A successful one moves the Requests at landing.
import type { Database } from "bun:sqlite";
import {
  GROUP_MERGE_ATTEMPTS,
  type GroupMergeLanding,
  type GroupMergeResult,
  ulid,
} from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { groupRepoTx } from "./request-groups-branch.ts";
import {
  consolidatedTx,
  consolidationBranches,
  consolidationOf,
} from "./request-groups-consolidation.ts";
import { CONFLICT_NOTE, manualText } from "./request-groups-merge-manual.ts";
import type {
  MergeApplied,
  MergeClaim,
  MergeConflict,
  MergeResult,
  MergeState,
  ReadyMerge,
  WantedMerge,
} from "./request-groups-merge-types.ts";
import { REFUSAL_COLS, type RefusalRow, syncedTx } from "./request-groups-refusal.ts";
import { clearRefusalTx, mergingOr, withdrawRefusalsTx, workingOr } from "./request-groups-wait.ts";

export { CONFLICT_NOTE, MANUAL_MAX, manualText } from "./request-groups-merge-manual.ts";
export type * from "./request-groups-merge-types.ts";

/** How long after its lease a claimed merge Run that said nothing counts as failed (ms). */
export const MERGE_GRACE_MS = 10 * 60 * 1000;

interface Row {
  id: string;
  code: string;
  merge_state: MergeState;
  merge_attempts: number;
  merge_claim: string | null;
  merge_fence: number;
  merge_lease_until: number | null;
  merge_branch: string | null;
  merge_base: string | null;
  merge_paths: string;
  merge_result: string | null;
}

const COLS = `id, code, merge_state, merge_attempts, merge_claim, merge_fence, merge_lease_until,
  merge_branch, merge_base, merge_paths, merge_result`;
export const MADE = "branch IS NOT NULL AND branch_made_at IS NOT NULL";

/**
 * A group a merge Run may serve: working, or merging with its sync wanted;
 * either one also while it waits only on its merge reason.
 */
export const OPEN = `(${workingOr("request_groups")}
  OR (${mergingOr("request_groups")} AND sync_state='wanted'))`;

const rowTx = (c: Database, where: string, key: string): Row | null =>
  c.query<Row, [string]>(`SELECT ${COLS} FROM request_groups WHERE ${where}`).get(key);

const pathsOf = (g: Row): string[] => JSON.parse(g.merge_paths) as string[];

/** The note of a Ticket that waits on the conflict of group `groupId`: the manual steps once its merge failed. */
export function conflictNoteTx(c: Database, groupId: string | null, why: string): string {
  const g = groupId === null ? null : rowTx(c, "id=?1", groupId);
  if (g?.merge_state === "failed")
    return `${CONFLICT_NOTE}${manualText(g.merge_branch ?? "", g.merge_base ?? "", pathsOf(g))}`;
  const text = `${why}${g === null ? "" : " A merge Run brings the base into the group branch."}`;
  return `${CONFLICT_NOTE}${text}`.slice(0, 1_000);
}

/**
 * A merge of the base into the branch of group `groupId` is wanted. A no-op
 * while it is wanted, running or ready; while failed it only keeps the
 * manual wait. The state after.
 */
export function mergeWantedTx(
  c: Database,
  groupId: string,
  conflict: MergeConflict,
  at: number,
): MergeState {
  const g = rowTx(c, "id=?1", groupId);
  if (g === null) return "idle";
  if (g.merge_state !== "idle") return g.merge_state;
  c.query(
    `UPDATE request_groups SET merge_state='wanted', merge_branch=?2, merge_base=?3,
            merge_paths=?4, merge_claim=NULL, merge_lease_until=NULL, merge_result=NULL,
            merge_note=NULL, merge_at=?5 WHERE id=?1`,
  ).run(groupId, conflict.branch, conflict.base, JSON.stringify(conflict.paths), at);
  return "wanted";
}

/**
 * The Queue's sync found that the base does not merge into the made branch of
 * group `code` of `repo`. null: no such group with a made branch in `repo`.
 */
export function syncConflict(
  db: ProjectDb,
  repo: string,
  code: string,
  conflict: MergeConflict,
): MergeApplied | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const g = rowTx(tx, `code=?1 COLLATE NOCASE AND ${OPEN} AND ${MADE}`, code);
      const bound = g === null ? null : groupRepoTx(tx, g.id);
      if (g === null || bound === null || bound.toLowerCase() !== repo.toLowerCase()) return null;
      if (consolidationOf(tx, g.id) !== null)
        return { applied: false, state: g.merge_state, failed: [] };
      const state = mergeWantedTx(tx, g.id, conflict, now(db));
      return { applied: g.merge_state !== state, state, failed: [] };
    }),
  );
}

/** One failed attempt of group `g`: wanted again, or failed after the last one. */
function failTx(c: Database, g: Row, why: string, at: number): MergeState {
  const attempts = g.merge_attempts + 1;
  const failed = attempts >= GROUP_MERGE_ATTEMPTS;
  const consolidation = consolidationOf(c, g.id) !== null;
  const manual = consolidation
    ? `${why.slice(0, 1900)} Repeat the group merge request to retry.`
    : manualText(g.merge_branch ?? "", g.merge_base ?? "", pathsOf(g));
  c.query(
    `UPDATE request_groups SET merge_state=?2, merge_attempts=?3, merge_claim=NULL,
            merge_lease_until=NULL, merge_result=NULL, merge_why=?4, merge_note=?5, merge_at=?6,
            merge_tell=?7
      WHERE id=?1`,
  ).run(
    g.id,
    failed ? "failed" : "wanted",
    attempts,
    why.slice(0, 2_000),
    failed ? manual : null,
    at,
    // The turn to failed is told to the lead once, by the next caller (request-groups-merge-tell.ts).
    failed ? 1 : 0,
  );
  if (failed && !consolidation) {
    // The Tickets that wait on the conflict now wait for the lead with the manual steps.
    c.query(
      `UPDATE work_tickets SET note=?3, rev=rev+1, updated_at=?2
        WHERE state='accepted' AND waits='lead' AND substr(note,1,length(?4))=?4
          AND request_id IN (SELECT request_id FROM request_group_items WHERE group_id=?1)`,
    ).run(g.id, at, `${CONFLICT_NOTE}${manual}`, CONFLICT_NOTE);
  }
  return failed ? "failed" : "wanted";
}

/** Claims whose Run said nothing within the lease and a grace: one failed attempt each. The codes turned failed. */
export function expireMergesTx(c: Database, at: number): string[] {
  const out: string[] = [];
  const stale = c
    .query<Row, [number]>(
      `SELECT ${COLS} FROM request_groups
        WHERE merge_state='running' AND merge_lease_until IS NOT NULL AND merge_lease_until < ?1`,
    )
    .all(at - MERGE_GRACE_MS);
  for (const g of stale) {
    const why = "The merge Run did not report before its lease and the grace ended.";
    if (failTx(c, g, why, at) === "failed") out.push(g.code);
  }
  return out;
}

/** The profile a merge of group `groupId` checks with: its Tickets' newest, else one of `repo`. */
function profileTx(c: Database, groupId: string, repo: string): string | null {
  const used = c
    .query<{ profile: string }, [string]>(
      `SELECT t.profile AS profile FROM work_tickets t
         JOIN request_group_items i ON i.request_id=t.request_id
         JOIN work_profiles p ON p.name=t.profile
        WHERE i.group_id=?1 AND t.state<>'superseded' AND t.profile IS NOT NULL AND t.profile<>''
        ORDER BY t.created_at DESC, t.id DESC LIMIT 1`,
    )
    .get(groupId);
  if (used !== null) return used.profile;
  return (
    c
      .query<{ name: string }, [string]>(
        "SELECT DISTINCT name FROM work_profiles WHERE repo=?1 COLLATE NOCASE ORDER BY name LIMIT 1",
      )
      .get(repo)?.name ?? null
  );
}

function wantedOf(c: Database, g: Row): WantedMerge | null {
  const repo = groupRepoTx(c, g.id);
  if (repo === null) return null;
  const branches = consolidationBranches(c, g.id);
  if (branches === null && consolidationOf(c, g.id) !== null) return null;
  return {
    code: g.code,
    branch: branches?.branch ?? g.merge_branch ?? "",
    base: branches?.base ?? g.merge_base ?? "",
    ...(branches === null ? {} : { consolidation: true }),
    paths: pathsOf(g),
    repo,
    attempt: g.merge_attempts + 1,
    profile: profileTx(c, g.id, repo),
  };
}

/**
 * The wanted merges of the project's working groups (expired claims counted
 * first, stale merge reasons withdrawn first: `withdrawn` names those groups).
 */
export function wantedMerges(db: ProjectDb): {
  jobs: WantedMerge[];
  failed: string[];
  withdrawn: string[];
} {
  const { failed, withdrawn } = write(db, (c) =>
    immediate(c, (tx) => {
      const at = now(db);
      return { failed: expireMergesTx(tx, at), withdrawn: withdrawRefusalsTx(tx, at) };
    }),
  );
  const jobs = read(db, (c) =>
    c
      .query<Row, []>(
        `SELECT ${COLS} FROM request_groups
          WHERE merge_state='wanted' AND ((${OPEN} AND ${MADE})
            OR id IN (SELECT target_id FROM request_group_consolidations)) ORDER BY seq`,
      )
      .all()
      .flatMap((g) => wantedOf(c, g) ?? []),
  );
  return { jobs, failed, withdrawn };
}

/** A lane claims the wanted merge of group `code` for `leaseMs`; one Run holds it at a time. null: no such group. */
export function claimMerge(db: ProjectDb, code: string, leaseMs: number): MergeClaim | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const at = now(db);
      const failed = expireMergesTx(tx, at);
      const g = rowTx(tx, "code=?1 COLLATE NOCASE", code);
      if (g === null) return null;
      const job = g.merge_state === "wanted" ? wantedOf(tx, g) : null;
      if (job === null) return { applied: false, state: g.merge_state, failed };
      const claim = ulid();
      const fence = g.merge_fence + 1;
      const until = at + leaseMs;
      tx.query(
        `UPDATE request_groups SET merge_state='running', merge_claim=?2, merge_fence=?3,
                merge_lease_until=?4, merge_at=?5, merge_branch=?6, merge_base=?7 WHERE id=?1`,
      ).run(g.id, claim, fence, until, at, job.branch, job.base);
      // The lane took it: the reason it gave for not taking it is gone, and the group works on.
      clearRefusalTx(tx, g.id, at);
      return {
        applied: true,
        state: "running",
        failed,
        claim: { claim, fence, lease_until: Math.ceil(until / 1000), job },
      };
    }),
  );
}

/** The Run reports on group `code`. Only the claim that holds the merge counts; null: no such group. */
export function mergeReport(
  db: ProjectDb,
  code: string,
  report: GroupMergeResult,
): MergeApplied | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const at = now(db);
      // A claim whose lease and grace ended is a failed attempt before its late report is read.
      const expired = expireMergesTx(tx, at);
      const g = rowTx(tx, "code=?1 COLLATE NOCASE", code);
      if (g === null) return null;
      const holds =
        g.merge_state === "running" &&
        g.merge_claim === report.claim &&
        g.merge_fence === report.fence;
      if (!holds) return { applied: false, state: g.merge_state, failed: expired };
      clearRefusalTx(tx, g.id, at);
      if (report.status === "failed") {
        const state = failTx(tx, g, report.reason, at);
        return {
          applied: true,
          state,
          failed: state === "failed" ? [...expired, g.code] : expired,
        };
      }
      const { old_head, base_sha, head_sha, ref, checks } = report;
      tx.query(
        `UPDATE request_groups SET merge_state='ready', merge_lease_until=NULL, merge_result=?2,
                merge_at=?3 WHERE id=?1`,
      ).run(g.id, JSON.stringify({ old_head, base_sha, head_sha, ref, checks }), at);
      return { applied: true, state: "ready", failed: expired };
    }),
  );
}

/** The finished merges of the groups of repository `repo`, for the Queue to land. */
export function readyMerges(db: ProjectDb, repo: string): ReadyMerge[] {
  return read(db, (c) =>
    c
      .query<Row, []>(
        `SELECT ${COLS} FROM request_groups WHERE merge_state='ready' AND merge_result IS NOT NULL
          ORDER BY seq`,
      )
      .all()
      .filter((g) => groupRepoTx(c, g.id)?.toLowerCase() === repo.toLowerCase())
      .map((g) => ({
        code: g.code,
        branch: g.merge_branch ?? "",
        base: g.merge_base ?? "",
        ...(consolidationBranches(c, g.id) === null ? {} : { consolidation: true }),
        ...(JSON.parse(g.merge_result as string) as MergeResult),
      })),
  );
}

/**
 * The Queue reports the landing of group `code`'s finished merge: landed (idle
 * again), stale (wanted again, no attempt counted) or refused (one failed
 * attempt). Only a ready merge of `repo` whose merge commit the report names
 * takes it (a late report on an earlier result changes nothing); null: no
 * such group.
 */
export function mergeLanding(
  db: ProjectDb,
  repo: string,
  code: string,
  landing: GroupMergeLanding,
): MergeApplied | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const at = now(db);
      const g = rowTx(tx, "code=?1 COLLATE NOCASE", code);
      if (g === null || groupRepoTx(tx, g.id)?.toLowerCase() !== repo.toLowerCase()) return null;
      const kept = g.merge_result === null ? null : (JSON.parse(g.merge_result) as MergeResult);
      const unchanged = { applied: false, state: g.merge_state, failed: [] };
      if (g.merge_state !== "ready" || kept === null || landing.head_sha !== kept.head_sha)
        return unchanged;
      if (landing.status === "landed" && consolidationBranches(tx, g.id) !== null) {
        consolidatedTx(tx, g.id, at);
        mergeResetTx(tx, g.id, at);
        return { applied: true, state: "idle", failed: [] };
      }
      if (landing.status === "refused") {
        const state = failTx(tx, g, landing.reason, at);
        return { applied: true, state, failed: state === "failed" ? [g.code] : [] };
      }
      const state = landing.status === "landed" ? "idle" : "wanted";
      tx.query(
        `UPDATE request_groups SET merge_state=?2, merge_claim=NULL, merge_lease_until=NULL,
                merge_result=NULL, merge_at=?3 WHERE id=?1`,
      ).run(g.id, state, at);
      // A merging group whose sync the Run served goes through the CI on the new branch head.
      const sql = `SELECT id, code, state, review_head, merged_at, ${REFUSAL_COLS}
        FROM request_groups WHERE id=?1 AND sync_state='wanted'`;
      const row =
        landing.status === "landed" ? tx.query<RefusalRow, [string]>(sql).get(g.id) : null;
      if (row !== null) syncedTx(tx, row, kept.head_sha, at);
      return { applied: true, state, failed: [] };
    }),
  );
}

/** The branch of group `groupId` is up to date with its base: the merge state, attempts and reason reset. */
export function mergeResetTx(c: Database, groupId: string, at: number): boolean {
  const cleared = clearRefusalTx(c, groupId, at);
  const reset =
    c
      .query(
        `UPDATE request_groups SET merge_state='idle', merge_attempts=0, merge_claim=NULL,
                merge_lease_until=NULL, merge_branch=NULL, merge_base=NULL, merge_paths='[]',
                merge_result=NULL, merge_why=NULL, merge_note=NULL, merge_tell=0, merge_at=?2
          WHERE id=?1 AND (merge_state<>'idle' OR merge_attempts>0)`,
      )
      .run(groupId, at).changes > 0;
  return reset || cleared;
}
