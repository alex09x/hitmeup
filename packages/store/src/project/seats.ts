/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Seats of remote members in a shared group, at its owner (hitmeup-store
// project/seats.rs). A link is not a seat:
//
// - the owner's admin DELEGATES seat authority for one link and one shared
//   group: how many seats, and whether the peer's list seats people at once
//   (`delegated`) or each seat waits for an owner admin's approval (`owner`);
// - the peer admin then sends signed seat lists; one applies only with a
//   HIGHER epoch than the last (compare-and-set in one transaction): an old
//   list never undoes a removal; the same epoch with the same digest is a
//   harmless retry, with another digest it is refused;
// - a list replaces the seats: those not on it are removed; new remote
//   principals are created by their identity (peer project, id there).

import type { Database } from "bun:sqlite";
import { ulid } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { syncTx } from "./group-directory.ts";
import { now as clockNow, type ProjectDb } from "./index.ts";
import { insertForeignTx, LOCAL } from "./principals.ts";

/** One member on a peer's seat list. */
export interface SeatEntry {
  /** Its id in the peer project. */
  remote_id: string;
  /** The display name its project lists. */
  name: string;
  /** Its functional roles there (`developer`, …), for addressing. */
  roles: string[];
}

/** What a seat list did: applied, or the same list again (nothing to do). */
export type SeatList = "applied" | "unchanged";

const invalid = (message: string) => new StoreError({ kind: "invalid", message });

/**
 * Whether `id` is an active HUMAN owner or admin: who grants another project
 * seats is a person, as for links.
 */
function admin(c: Database, id: string): boolean {
  return (
    c
      .query(
        `SELECT 1 FROM principals WHERE id=?1 AND removed_at IS NULL
               AND ${LOCAL} AND kind='human' AND role IN ('owner','admin')`,
      )
      .get(id) !== null
  );
}

/**
 * Delegate seats of `groupId` to link `linkId` (an active link that shares
 * that group), as `actor` (an owner or admin). Again: the limits take
 * effect AT ONCE: a new limit below the seats held removes them all, and a
 * switch to owner approval puts every seat back to waiting.
 */
export function delegateSeats(
  db: ProjectDb,
  actor: string,
  linkId: string,
  groupId: string,
  maxSeats: number,
  approval: string,
  now: number,
): void {
  if ((approval !== "delegated" && approval !== "owner") || maxSeats < 0) {
    throw invalid("approval is delegated or owner; max_seats >= 0");
  }
  write(db, (c) =>
    immediate(c, (tx) => {
      if (!admin(tx, actor)) throw new StoreError({ kind: "forbidden" });
      const shares = tx
        .query(
          `SELECT 1 FROM links l, shared_groups s
                   WHERE l.id=?1 AND l.state='active' AND s.group_id=?2 AND EXISTS (
                     SELECT 1 FROM json_each(l.share_out) WHERE json_extract(value, '$.id') = ?2)`,
        )
        .get(linkId, groupId);
      if (shares === null) throw new StoreError({ kind: "not_found" });
      const before = tx
        .query<{ approval: string }, [string, string]>(
          "SELECT approval FROM seat_delegations WHERE link_id=?1 AND group_id=?2",
        )
        .get(linkId, groupId)?.approval;
      tx.query(
        `INSERT INTO seat_delegations(link_id, group_id, max_seats, approval, granted_by, granted_at)
                 VALUES (?1,?2,?3,?4,?5,?6)
                 ON CONFLICT(link_id, group_id) DO UPDATE SET max_seats=excluded.max_seats,
                   approval=excluded.approval, granted_by=excluded.granted_by, granted_at=excluded.granted_at`,
      ).run(linkId, groupId, maxSeats, approval, actor, now);
      const held =
        tx
          .query<{ n: number }, [string, string]>(
            "SELECT COUNT(*) AS n FROM remote_seats WHERE link_id=?1 AND group_id=?2",
          )
          .get(linkId, groupId)?.n ?? 0;
      const switched = before !== undefined && before !== approval;
      if (held > maxSeats) {
        // A new seat generation: the peer learns it from the pages and sends
        // a new list, under a higher epoch.
        tx.query("DELETE FROM remote_seats WHERE link_id=?1 AND group_id=?2").run(linkId, groupId);
        tx.query(
          "UPDATE seat_delegations SET seat_gen = seat_gen + 1 WHERE link_id=?1 AND group_id=?2",
        ).run(linkId, groupId);
      } else if (switched && approval === "owner") {
        // A new approval generation: every seat waits again, and an approval
        // given under the old one counts no more.
        const generation = tx
          .query<{ g: number }, [string, string]>(
            `UPDATE seat_delegations SET approval_gen = approval_gen + 1
                     WHERE link_id=?1 AND group_id=?2 RETURNING approval_gen AS g`,
          )
          .get(linkId, groupId)?.g;
        tx.query(
          "UPDATE remote_seats SET approved=0, approval_gen=?3 WHERE link_id=?1 AND group_id=?2",
        ).run(linkId, groupId, generation ?? 0);
      } else if (switched) {
        tx.query("UPDATE remote_seats SET approved=1 WHERE link_id=?1 AND group_id=?2").run(
          linkId,
          groupId,
        );
      }
      // What the directory shows changed with it: logged now.
      syncTx(tx, groupId, now);
    }),
  );
}

/** A JSON array of strings as Rust writes it here: quotes and backslashes dropped. */
const rolesJson = (roles: readonly string[]) =>
  `[${roles.map((r) => `"${r.replaceAll(/["\\]/g, "")}"`).join(",")}]`;

/**
 * Apply the peer's seat list for `groupId` over link `linkId`: `seats` are
 * the peer's members (their id there, the display name and functional roles
 * their project lists), `epoch` its list number and `digest` the list's
 * digest (the caller verified the signature).
 */
export function applySeatList(
  db: ProjectDb,
  linkId: string,
  groupId: string,
  epoch: number,
  digest: string,
  seats: readonly SeatEntry[],
  now: number,
): SeatList {
  return write(db, (c) =>
    immediate(c, (tx): SeatList => {
      const d = tx
        .query<
          {
            max_seats: number;
            approval: string;
            list_epoch: number;
            list_digest: string | null;
            peer: string;
          },
          [string, string]
        >(
          `SELECT d.max_seats AS max_seats, d.approval AS approval, d.list_epoch AS list_epoch,
                       d.list_digest AS list_digest, l.peer_project_id AS peer
                     FROM seat_delegations d JOIN links l ON l.id = d.link_id
                     WHERE d.link_id=?1 AND d.group_id=?2 AND l.state='active'`,
        )
        .get(linkId, groupId);
      // No delegation for this link and group: no seat authority.
      if (d === null) throw new StoreError({ kind: "forbidden" });
      if (epoch < d.list_epoch) throw invalid("a seat list older than the last applied one");
      if (epoch === d.list_epoch) {
        if (d.list_digest === digest) return "unchanged";
        throw invalid("another seat list under the same epoch");
      }
      if (seats.length > d.max_seats) throw invalid("more seats than delegated");
      const ids: string[] = [];
      for (const seat of seats) {
        let id = tx
          .query<{ id: string }, [string, string]>(
            "SELECT id FROM principals WHERE remote_project_id=?1 AND remote_principal_id=?2",
          )
          .get(d.peer, seat.remote_id)?.id;
        if (id === undefined) {
          id = ulid();
          insertForeignTx(
            tx,
            {
              id,
              name: "",
              kind: "remote",
              account_id: null,
              role: null,
              audit: false,
              about: null,
              created_at: now,
              paused_at: null,
              removed_at: null,
              roles: [],
            },
            [d.peer, seat.remote_id],
          );
        }
        // A new seat waits for approval in owner mode; a continuing one keeps
        // its grant and approval; both take the directory entry of this list.
        tx.query(
          `INSERT INTO remote_seats(link_id, group_id, principal_id, grant_epoch, approved,
                       display_name, roles, approval_gen)
                     VALUES (?1,?2,?3,?4,?5,?6,?7,
                       (SELECT approval_gen FROM seat_delegations WHERE link_id=?1 AND group_id=?2))
                     ON CONFLICT DO UPDATE SET display_name=excluded.display_name, roles=excluded.roles`,
        ).run(
          linkId,
          groupId,
          id,
          epoch,
          d.approval === "delegated" ? 1 : 0,
          seat.name,
          rolesJson(seat.roles),
        );
        ids.push(id);
      }
      // Not on the list: removed. (Ids are ULIDs: plain JSON strings.)
      tx.query(
        `DELETE FROM remote_seats WHERE link_id=?1 AND group_id=?2
                   AND principal_id NOT IN (SELECT value FROM json_each(?3))`,
      ).run(linkId, groupId, `[${ids.map((i) => `"${i}"`).join(",")}]`);
      // The generation this list was applied in: what its (repeated)
      // acknowledgment reports, whatever clears seats later.
      tx.query(
        `UPDATE seat_delegations SET list_epoch=?3, list_digest=?4, list_gen=seat_gen
                 WHERE link_id=?1 AND group_id=?2`,
      ).run(linkId, groupId, epoch, digest);
      syncTx(tx, groupId, now);
      return "applied";
    }),
  );
}

/**
 * Approve the waiting seat of `principalId` granted by list `grantEpoch`
 * under the owner's approval generation `approvalGen`, as `actor` (an owner
 * or admin). An approval for an earlier grant, or from before an approval
 * reset, finds nothing (`not_found`).
 */
export function approveSeat(
  db: ProjectDb,
  actor: string,
  linkId: string,
  groupId: string,
  principalId: string,
  grant: readonly [grantEpoch: number, approvalGen: number],
): void {
  const at = clockNow(db);
  write(db, (c) =>
    immediate(c, (tx) => {
      if (!admin(tx, actor)) throw new StoreError({ kind: "forbidden" });
      const { changes } = tx
        .query(
          `UPDATE remote_seats SET approved=1
                 WHERE link_id=?1 AND group_id=?2 AND principal_id=?3 AND grant_epoch=?4
                   AND approval_gen=?5 AND approval_gen = (SELECT approval_gen FROM seat_delegations
                     WHERE link_id=?1 AND group_id=?2)`,
        )
        .run(linkId, groupId, principalId, grant[0], grant[1]);
      if (changes === 0) throw new StoreError({ kind: "not_found" });
      syncTx(tx, groupId, at);
    }),
  );
}
