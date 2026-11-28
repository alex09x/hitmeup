/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The replica's seat publisher (hitmeup-store project/replica_seats.rs):
// the seat list this project sends a group's owner, and its state per LINK
// INSTANCE (a relink starts over). A list is kept, exactly, from before it
// is sent until the owner's signed acknowledgment of that very list: a lost
// answer is settled by sending the same bytes again, never other content
// under the same epoch. The owner's seat state seen in its pages asks for a
// new list even when the roster here didn't change.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import type { ProjectDb } from "./index.ts";
import { LOCAL } from "./principals.ts";
import type { OwnerGroup } from "./replica-admission.ts";
import type { SeatEntry } from "./seats.ts";

/** A replica's seat publisher state over its current link instance. */
export interface SeatPublisher {
  /** The last list the owner acknowledged: epoch and list digest. */
  acked_epoch: number;
  acked_digest: string | null;
  /** The owner's seat generation that acknowledgment carried. */
  acked_gen: number;
  /** The owner's seat state in its latest page: generation (0: no delegation) and its last list epoch. */
  owner_gen: number;
  owner_epoch: number;
  /** The list in flight. */
  pending: { epoch: number; body: string; digest: string } | null;
}

/** Start over when the replica's link instance changed; nothing when `linkId` isn't the replica's link now. */
function resetTx(c: Database, g: OwnerGroup, linkId: string): void {
  c.query(
    `UPDATE replica_groups SET seat_link_id=?3, seat_epoch=0, seat_digest=NULL, seat_gen=0,
           owner_seat_gen=0, owner_seat_epoch=0, pending_epoch=NULL, pending_body=NULL, pending_digest=NULL
         WHERE owner_project_id=?1 AND group_id=?2 AND link_id=?3 AND seat_link_id IS NOT ?3`,
  ).run(g.owner, g.gid, linkId);
}

/**
 * The seat list this project sends the owner for replica `localGid`: its
 * members there as this project sees them (no sponsor's own seat; an agent
 * or service only while its owner holds a seat in the group, a sponsor seat
 * included; nobody whose admission still waits for the owner's fence), with
 * names and functional roles, by id.
 */
export function replicaSeatList(db: ProjectDb, localGid: string): SeatEntry[] {
  return read(db, (c) => {
    const rows = c
      .query<{ id: string; name: string }, [string]>(
        `SELECT p.id AS id, p.name AS name FROM group_members gm JOIN principals p ON p.id = gm.principal_id
                 WHERE gm.group_id=?1 AND gm.left_at IS NULL AND gm.role <> 'sponsor'
                   AND gm.admission IS NULL
                   AND p.removed_at IS NULL AND p.${LOCAL}
                   AND (p.kind = 'human' OR EXISTS (
                     SELECT 1 FROM ownership o
                       JOIN principals op ON op.account_id = o.owner_account_id AND op.removed_at IS NULL
                       JOIN group_members ogm ON ogm.principal_id = op.id AND ogm.group_id = gm.group_id
                            AND ogm.left_at IS NULL AND ogm.admission IS NULL
                     WHERE o.agent_id = p.id AND o.until IS NULL))
                 ORDER BY p.id`,
      )
      .all(localGid);
    const roles = c.query<{ role: string }, [string]>(
      "SELECT role FROM functional_roles WHERE principal_id=?1 ORDER BY role",
    );
    return rows.map(({ id, name }) => ({
      remote_id: id,
      name,
      roles: roles.all(id).map((r) => r.role),
    }));
  });
}

type PublisherRow = Omit<SeatPublisher, "pending"> & {
  pending_epoch: number | null;
  pending_body: string | null;
  pending_digest: string | null;
};

/**
 * The publisher state of replica `g` over link instance `linkId` (reset
 * first if the replica moved to it); null when the replica isn't over that
 * link.
 */
export function seatPublisher(db: ProjectDb, g: OwnerGroup, linkId: string): SeatPublisher | null {
  return write(db, (c) => {
    resetTx(c, g, linkId);
    const r = c
      .query<PublisherRow, [string, string, string]>(
        `SELECT seat_epoch AS acked_epoch, seat_digest AS acked_digest, seat_gen AS acked_gen,
                        owner_seat_gen AS owner_gen, owner_seat_epoch AS owner_epoch,
                        pending_epoch, pending_body, pending_digest
                 FROM replica_groups WHERE owner_project_id=?1 AND group_id=?2 AND link_id=?3`,
      )
      .get(g.owner, g.gid, linkId);
    if (r === null) return null;
    const { pending_epoch: epoch, pending_body: body, pending_digest: digest, ...acked } = r;
    const pending =
      epoch !== null && body !== null && digest !== null ? { epoch, body, digest } : null;
    return { ...acked, pending };
  });
}

/** Record the owner's seat state from a verified page over `linkId`: its seat generation (0: no delegation) and last list epoch. */
export function noteOwnerSeats(
  db: ProjectDb,
  g: OwnerGroup,
  linkId: string,
  ownerGen: number,
  ownerEpoch: number,
): void {
  write(db, (c) => {
    resetTx(c, g, linkId);
    c.query(
      `UPDATE replica_groups SET owner_seat_gen=?4, owner_seat_epoch=?5
                 WHERE owner_project_id=?1 AND group_id=?2 AND link_id=?3 AND seat_link_id=?3`,
    ).run(g.owner, g.gid, linkId, ownerGen, ownerEpoch);
  });
}

/**
 * Keep list `body` (digest `digest`) under `epoch` as the one in flight over
 * `linkId`, BEFORE it is sent; it may replace one in flight under a LOWER
 * epoch. False otherwise, or if the replica moved.
 */
export function beginSeatList(
  db: ProjectDb,
  g: OwnerGroup,
  linkId: string,
  epoch: number,
  body: string,
  digest: string,
): boolean {
  return write(
    db,
    (c) =>
      c
        .query(
          `UPDATE replica_groups SET pending_epoch=?4, pending_body=?5, pending_digest=?6
                 WHERE owner_project_id=?1 AND group_id=?2 AND link_id=?3 AND seat_link_id=?3
                   AND (pending_epoch IS NULL OR pending_epoch < ?4) AND ?4 > seat_epoch`,
        )
        .run(g.owner, g.gid, linkId, epoch, body, digest).changes === 1,
  );
}

/**
 * The owner acknowledged the list in flight under `epoch` over `linkId`, at
 * its seat generation `ownerGen`: it is the last one sent. False (nothing
 * changes) unless exactly that list is in flight over that link instance.
 */
export function ackSeatList(
  db: ProjectDb,
  g: OwnerGroup,
  linkId: string,
  epoch: number,
  ownerGen: number,
): boolean {
  return write(
    db,
    (c) =>
      c
        .query(
          `UPDATE replica_groups SET seat_epoch=pending_epoch, seat_digest=pending_digest,
                   seat_gen=?5, owner_seat_gen=MAX(owner_seat_gen, ?5),
                   owner_seat_epoch=MAX(owner_seat_epoch, pending_epoch),
                   pending_epoch=NULL, pending_body=NULL, pending_digest=NULL
                 WHERE owner_project_id=?1 AND group_id=?2 AND link_id=?3 AND seat_link_id=?3
                   AND pending_epoch=?4`,
        )
        .run(g.owner, g.gid, linkId, epoch, ownerGen).changes === 1,
  );
}
