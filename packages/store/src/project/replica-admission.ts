/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// from_join admission to replicas (hitmeup-store
// project/replica_admission.rs). A join to the replica of a from_join group
// is `pending` (it sees no history) until the owner's signed fence, its head
// when asked, arrives; it is then `fenced` until the replica has applied up
// to the fence, and joins with `joined_seq` = the local seq that position
// ended at. Copies are applied in gseq order, so everything the owner logged
// up to the fence stays before the boundary, however late it is imported.
// Each seat gets its own fence: an agent's and its owner's alike.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { retireUnreadableTx } from "./deliveries.ts";
import type { ProjectDb } from "./index.ts";

/** A replica as the owner names it. */
export interface OwnerGroup {
  owner: string;
  gid: string;
}

/**
 * Settle the fenced admissions of replica (`owner`, `gid`) that the log
 * applied up to `mark` has reached, inside the caller's transaction: run
 * after each applied position, so a copy made right after a fence is
 * delivered to the member it admitted.
 */
export function settleTx(c: Database, owner: string, gid: string, mark: number): void {
  c.query(
    `UPDATE group_members SET admission = NULL,
           joined_seq = COALESCE((SELECT e.local_seq FROM replica_events e
               WHERE e.owner_project_id=?1 AND e.group_id=?2 AND e.gseq <= group_members.admission_fence
                 AND e.epoch = (SELECT epoch FROM replica_groups WHERE owner_project_id=?1 AND group_id=?2)
               ORDER BY e.gseq DESC LIMIT 1), 0)
         WHERE admission = 'fenced' AND left_at IS NULL
           AND group_id = (SELECT local_group_id FROM replica_groups WHERE owner_project_id=?1 AND group_id=?2)
           AND admission_fence <= ?3`,
  ).run(owner, gid, mark);
}

/** The newest membership waiting for a fence in replica `g`, if any: a fence asked for now covers it and those before. */
export function pendingAdmission(db: ProjectDb, g: OwnerGroup): number | null {
  return read(
    db,
    (c) =>
      c
        .query<{ n: number | null }, [string, string]>(
          `SELECT MAX(gm.id) AS n FROM group_members gm JOIN replica_groups r ON r.local_group_id = gm.group_id
                 WHERE r.owner_project_id=?1 AND r.group_id=?2 AND gm.admission='pending' AND gm.left_at IS NULL`,
        )
        .get(g.owner, g.gid)?.n ?? null,
  );
}

/** The replica (`g`) over active link `linkId`: its local group, epoch and watermark; `not_found` otherwise. */
export function replicaOverTx(
  c: Database,
  linkId: string,
  g: OwnerGroup,
): { local: string; epoch: number; watermark: number } {
  const r = c
    .query<{ local: string; epoch: number; watermark: number }, [string, string, string]>(
      `SELECT r.local_group_id AS local, r.epoch AS epoch, r.watermark AS watermark FROM replica_groups r
                     JOIN links l ON l.id = r.link_id
                     WHERE r.owner_project_id=?1 AND r.group_id=?2 AND r.link_id=?3 AND l.state='active'`,
    )
    .get(g.owner, g.gid, linkId);
  if (r === null) throw new StoreError({ kind: "not_found" });
  return r;
}

/**
 * The owner's fence `head` at `epoch` for replica `g`, fetched over link
 * `linkId` (the replica's, active): it fences the memberships pending up to
 * `upto` (asked for before the request went), and those the applied log
 * reached join now. How many were fenced.
 */
export function fenceAdmissions(
  db: ProjectDb,
  linkId: string,
  g: OwnerGroup,
  epoch: number,
  head: number,
  upto: number,
): number {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const r = replicaOverTx(tx, linkId, g);
      if (r.epoch !== 0 && r.epoch !== epoch) {
        throw new StoreError({
          kind: "invalid",
          message: `a fence of epoch ${epoch}, the replica is at ${r.epoch}`,
        });
      }
      // A fence before any page pins the replica's epoch: a page of another
      // epoch can't satisfy it (epoch changes are refused).
      tx.query(
        "UPDATE replica_groups SET epoch=?3 WHERE owner_project_id=?1 AND group_id=?2 AND epoch=0",
      ).run(g.owner, g.gid, epoch);
      const { changes } = tx
        .query(
          `UPDATE group_members SET admission='fenced', admission_fence=?2
                 WHERE group_id=?1 AND admission='pending' AND left_at IS NULL AND id <= ?3`,
        )
        .run(r.local, head, upto);
      settleTx(tx, g.owner, g.gid, r.watermark);
      return changes;
    }),
  );
}

/**
 * Follow the owner's history rule for replica `g` over link `linkId`, as its
 * signed page says (`all` or `from_join`): switched to from_join, every
 * member waits for a fence again (it sees no history until then), and the
 * work it had there retires as access lost; switched to all, every member
 * sees the whole history. Whether it changed.
 */
export function noteOwnerHistory(
  db: ProjectDb,
  linkId: string,
  g: OwnerGroup,
  history: string,
  now: number,
): boolean {
  if (history !== "all" && history !== "from_join") return false;
  return write(db, (c) =>
    immediate(c, (tx) => {
      const local = tx
        .query<{ id: string }, [string, string, string, string]>(
          `SELECT r.local_group_id AS id FROM replica_groups r JOIN links l ON l.id = r.link_id
                     JOIN groups g ON g.id = r.local_group_id
                     WHERE r.owner_project_id=?1 AND r.group_id=?2 AND r.link_id=?3 AND l.state='active'
                       AND g.history <> ?4`,
        )
        .get(g.owner, g.gid, linkId, history);
      if (local === null) return false;
      tx.query("UPDATE groups SET history=?2 WHERE id=?1").run(local.id, history);
      if (history === "from_join") {
        tx.query(
          `UPDATE group_members SET joined_seq=9223372036854775807, admission='pending', admission_fence=NULL
                     WHERE group_id=?1 AND left_at IS NULL`,
        ).run(local.id);
        retireUnreadableTx(tx, local.id, now);
      } else {
        tx.query(
          `UPDATE group_members SET joined_seq=0, admission=NULL, admission_fence=NULL
                     WHERE group_id=?1 AND left_at IS NULL`,
        ).run(local.id);
      }
      return true;
    }),
  );
}

/**
 * The owner's admission fence for its group `groupId` as shared over the
 * ACTIVE link `linkId`: its epoch and head now; null when that link doesn't
 * share it.
 */
export function admissionFence(
  db: ProjectDb,
  linkId: string,
  groupId: string,
): { epoch: number; head: number } | null {
  return read(db, (c) =>
    c
      .query<{ epoch: number; head: number }, [string, string]>(
        `SELECT s.epoch AS epoch, s.head AS head FROM shared_groups s JOIN links l ON l.id=?1
                 WHERE s.group_id=?2 AND l.state='active' AND EXISTS (
                   SELECT 1 FROM json_each(l.share_out) WHERE json_extract(value, '$.id') = ?2)`,
      )
      .get(linkId, groupId),
  );
}

/** The admission state of `principalId`'s active membership in `groupId`: `pending`, `fenced` or null. */
export function admission(db: ProjectDb, groupId: string, principalId: string): string | null {
  return read(
    db,
    (c) =>
      c
        .query<{ a: string | null }, [string, string]>(
          "SELECT admission AS a FROM group_members WHERE group_id=?1 AND principal_id=?2 AND left_at IS NULL",
        )
        .get(groupId, principalId)?.a ?? null,
  );
}
