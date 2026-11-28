/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Reading remote seats (hitmeup-store project/seat_reads.rs): the grant a
// seat holds now, the seats waiting for approval, and the owner's directory
// of seated remote members (whom its fan-out addresses, `@<alias>/<name>`).

import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";

/** A remote member seated in a shared group, as the owner addresses it. */
export interface RemoteMember {
  /** The local (remote-kind) principal. */
  principal_id: string;
  /** The link's alias here (`@<alias>/<name>` addresses it). */
  alias: string;
  name: string;
  roles: string[];
}

/** A seat waiting for an owner admin's approval. */
export interface WaitingSeat {
  principal_id: string;
  grant_epoch: number;
  approval_gen: number;
  /** The name its project's seat list gives (a remote principal has none here). */
  name: string;
}

/**
 * The grant epoch of the peer's principal `remoteId`'s APPROVED seat in
 * `groupId` over the ACTIVE link `linkId` now, if any.
 */
export function seatGrant(
  db: ProjectDb,
  linkId: string,
  groupId: string,
  remoteId: string,
): number | null {
  return read(
    db,
    (c) =>
      c
        .query<{ g: number }, [string, string, string]>(
          `SELECT s.grant_epoch AS g FROM remote_seats s
                   JOIN links l ON l.id = s.link_id
                   JOIN principals p ON p.id = s.principal_id
                   WHERE s.link_id=?1 AND s.group_id=?2 AND s.approved=1 AND l.state='active'
                     AND p.remote_project_id = l.peer_project_id AND p.remote_principal_id=?3`,
        )
        .get(linkId, groupId, remoteId)?.g ?? null,
  );
}

/** Seats waiting for an owner admin's approval in `groupId` over link `linkId`. */
export function waitingSeats(db: ProjectDb, linkId: string, groupId: string): WaitingSeat[] {
  return read(db, (c) =>
    c
      .query<WaitingSeat, [string, string]>(
        `SELECT principal_id, grant_epoch, approval_gen, COALESCE(display_name, '') AS name FROM remote_seats
                 WHERE link_id=?1 AND group_id=?2 AND approved=0 ORDER BY principal_id`,
      )
      .all(linkId, groupId),
  );
}

/**
 * The remote members seated (approved, over an active link) in `groupId`:
 * whom the owner's fan-out addresses beyond its own.
 */
export function remoteAudience(db: ProjectDb, groupId: string): RemoteMember[] {
  return read(db, (c) =>
    c
      .query<Omit<RemoteMember, "roles"> & { roles: string }, [string]>(
        `SELECT s.principal_id AS principal_id, l.alias AS alias, COALESCE(s.display_name, '') AS name,
                   s.roles AS roles
                 FROM remote_seats s JOIN links l ON l.id = s.link_id
                 JOIN principals p ON p.id = s.principal_id
                 WHERE s.group_id=?1 AND s.approved=1 AND l.state='active' AND p.kind='remote'
                   AND p.remote_project_id = l.peer_project_id
                 ORDER BY s.principal_id`,
      )
      .all(groupId)
      .map((r) => ({
        ...r,
        roles: c
          .query<{ value: string }, [string]>("SELECT value FROM json_each(?1)")
          .all(r.roles)
          .map((x) => x.value),
      })),
  );
}

/**
 * The owner's seat state for `groupId` over link `linkId`, as its pages
 * report it; null without a delegation.
 */
export function seatState(
  db: ProjectDb,
  linkId: string,
  groupId: string,
): { seat_gen: number; list_epoch: number } | null {
  return read(db, (c) =>
    c
      .query<{ seat_gen: number; list_epoch: number }, [string, string]>(
        "SELECT seat_gen, list_epoch FROM seat_delegations WHERE link_id=?1 AND group_id=?2",
      )
      .get(linkId, groupId),
  );
}

/** The seat generation list `epoch` was applied in; null unless it is the last list. */
export function listGen(
  db: ProjectDb,
  linkId: string,
  groupId: string,
  epoch: number,
): number | null {
  return read(
    db,
    (c) =>
      c
        .query<{ g: number }, [string, string, number]>(
          "SELECT list_gen AS g FROM seat_delegations WHERE link_id=?1 AND group_id=?2 AND list_epoch=?3",
        )
        .get(linkId, groupId, epoch)?.g ?? null,
  );
}

/** Whether `remoteId` holds an approved seat now (any grant). */
export function seated(db: ProjectDb, linkId: string, groupId: string, remoteId: string): boolean {
  return seatGrant(db, linkId, groupId, remoteId) !== null;
}

/**
 * Whether `remoteId` holds an approved seat now under exactly the grant
 * `grantEpoch` (an old grant, removed and given again, is not the same seat).
 */
export function seatedAt(
  db: ProjectDb,
  linkId: string,
  groupId: string,
  remoteId: string,
  grantEpoch: number,
): boolean {
  return seatGrant(db, linkId, groupId, remoteId) === grantEpoch;
}
