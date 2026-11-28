/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Deliveries: one row per (message, recipient) (hitmeup-store
// project/deliveries.rs). States only move forward: pending → delivered →
// read → acked. Each change is an event.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { event } from "./events.ts";
import { liveNow, liveSql } from "./expiry.ts";
import type { ProjectDb } from "./index.ts";
import { checkHolder } from "./leases.ts";
import { projectRetentionTx } from "./retention.ts";

/** A delivery row. */
export interface Delivery {
  message_id: string;
  recipient_id: string;
  attention: string;
  reason: string | null;
  state: string;
  delivered_at: number | null;
  read_at: number | null;
  acked_at: number | null;
  updated_at: number | null;
  /** Seq of the message (for ordering). */
  seq: number;
  /** Why the delivery was retired (`access_revoked`). */
  retired: string | null;
  /** The agent session holding the delivery lease (the last taker). */
  taken_by: string | null;
  /** When that lease lapses, unix ms. */
  lease_expires_at: number | null;
  /** The agent session that handled it (took or acked), kept after the lease. */
  handled_by: string | null;
}

export const DELIVERY_COLS = `d.message_id AS message_id, d.recipient_id AS recipient_id, d.attention AS attention,
  d.reason AS reason, d.state AS state, d.delivered_at AS delivered_at, d.read_at AS read_at,
  d.acked_at AS acked_at, d.updated_at AS updated_at, m.seq AS seq, d.retired_reason AS retired,
  d.lease_session_id AS taken_by, d.lease_expires_at AS lease_expires_at, d.handled_by AS handled_by`;

/** Inbox filter. */
export interface InboxFilter {
  /** Only deliveries not yet acked. */
  unacked: boolean;
  /** Only `wake` or only `passive`. */
  attention: string | null;
  /** Newest first, at most this many. */
  limit: number;
  /** Only messages with seq below this (paging). */
  before: number | null;
  /**
   * Only ACTIONABLE deliveries at this time (unix ms): not retired, and the
   * message live by the retention rule.
   */
  active_at: number | null;
}

/** A recipient's deliveries, newest first. */
export function inbox(db: ProjectDb, recipientId: string, f: InboxFilter): Delivery[] {
  return read(db, (c) => {
    const proj = projectRetentionTx(c).messages;
    const sql = `SELECT ${DELIVERY_COLS} FROM deliveries d JOIN messages m ON m.id = d.message_id
                 WHERE d.recipient_id=?1 AND m.deleted_at IS NULL
                 ${f.unacked ? "AND d.state IN ('pending','delivered','read')" : ""}
                 ${f.attention !== null ? "AND d.attention=?2" : "AND ?2 IS NULL"}
                 AND (?5 IS NULL OR (d.retired_reason IS NULL AND ${liveSql("m", "?5", "?6")}))
                 AND m.seq < ?4 ORDER BY m.seq DESC LIMIT ?3`;
    return c
      .query<Delivery, [string, string | null, number, number, number | null, number | null]>(sql)
      .all(
        recipientId,
        f.attention,
        Math.max(f.limit, 1),
        f.before ?? Number.MAX_SAFE_INTEGER,
        f.active_at,
        proj,
      );
  });
}

/** One delivery. */
export function delivery(db: ProjectDb, messageId: string, recipientId: string): Delivery | null {
  return read(db, (c) =>
    c
      .query<Delivery, [string, string]>(
        `SELECT ${DELIVERY_COLS} FROM deliveries d JOIN messages m ON m.id = d.message_id
                     WHERE d.message_id=?1 AND d.recipient_id=?2`,
      )
      .get(messageId, recipientId),
  );
}

/** All deliveries of a message. */
export function deliveriesOf(db: ProjectDb, messageId: string): Delivery[] {
  return read(db, (c) =>
    c
      .query<Delivery, [string]>(
        `SELECT ${DELIVERY_COLS} FROM deliveries d JOIN messages m ON m.id = d.message_id
                 WHERE d.message_id=?1 ORDER BY d.recipient_id`,
      )
      .all(messageId),
  );
}

const RANK: Record<string, number> = { pending: 0, delivered: 1, read: 2, acked: 3 };

/**
 * Mark a delivery read or acked. Marks never move a state back; a no-op
 * returns the row unchanged. `not_found` when the caller has no such
 * delivery. From an agent `session`, an ack of a live delivery is refused
 * while another session holds the lease (`delivery_taken`). An ack ends the
 * work: the lease is released and the session is kept as `handled_by`. A
 * read never takes anything.
 */
export function markDelivery(
  db: ProjectDb,
  messageId: string,
  recipientId: string,
  mark: "read" | "acked",
  session: string | null,
  now: number,
): Delivery {
  write(db, (c) =>
    immediate(c, (tx) => {
      const row = tx
        .query<{ state: string; retired: number }, [string, string]>(
          "SELECT state, retired_at IS NOT NULL AS retired FROM deliveries WHERE message_id=?1 AND recipient_id=?2",
        )
        .get(messageId, recipientId);
      if (row === null) throw new StoreError({ kind: "not_found" });
      if (row.state === "acked") return;
      // Reading or acking shows the recipient had it: handed.
      tx.query(
        "UPDATE deliveries SET handed_at=COALESCE(handed_at, ?3) WHERE message_id=?1 AND recipient_id=?2",
      ).run(messageId, recipientId, now);
      // A message past its ttl or retention is history like a retired
      // delivery: an ack is allowed, but it is nobody's work.
      const history = row.retired === 1 || !liveNow(tx, messageId, now);
      if (session !== null && mark === "acked" && !history) {
        checkHolder(tx, messageId, recipientId, session, now);
      }
      if (mark === "acked") {
        tx.query(
          `UPDATE deliveries SET lease_session_id=NULL, lease_expires_at=NULL,
                       handled_by=CASE WHEN ?4 THEN handled_by ELSE COALESCE(?3, handled_by) END
                     WHERE message_id=?1 AND recipient_id=?2`,
        ).run(messageId, recipientId, session, history ? 1 : 0);
      }
      if ((RANK[row.state] ?? 9) < (RANK[mark] ?? 9)) {
        tx.query(
          `UPDATE deliveries SET state=?3, updated_at=?4,
                       read_at=COALESCE(read_at, ?4),
                       acked_at=CASE WHEN ?3='acked' THEN ?4 ELSE acked_at END
                     WHERE message_id=?1 AND recipient_id=?2`,
        ).run(messageId, recipientId, mark, now);
        const payload = `{"message_id":"${messageId}","recipient":"${recipientId}","state":"${mark}"}`;
        event(tx, "delivery.updated", messageId, `principal:${recipientId}`, payload, now);
      }
    }),
  );
  const d = delivery(db, messageId, recipientId);
  if (d === null) throw new StoreError({ kind: "not_found" });
  return d;
}

/**
 * The deliveries a from_join group's members lost (`?1` = now); the caller
 * closes the parenthesis, narrowing it first if it wants.
 */
export const RETIRE_UNREADABLE = `UPDATE deliveries SET retired_at=?1, retired_reason='access_revoked', updated_at=?1
 WHERE retired_at IS NULL AND state IN ('pending','delivered','read')
   AND EXISTS (SELECT 1 FROM messages m JOIN groups g ON g.id = m.chat_id AND m.chat_kind = 'group'
     WHERE m.id = deliveries.message_id AND g.history = 'from_join'
       AND (EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id
                      AND gm.principal_id = deliveries.recipient_id AND gm.left_at IS NULL AND m.seq <= gm.joined_seq)
            OR EXISTS (SELECT 1 FROM ownership o JOIN principals op ON op.account_id = o.owner_account_id
                         JOIN group_members ogm ON ogm.principal_id = op.id AND ogm.group_id = g.id
                           AND ogm.left_at IS NULL
                       WHERE o.agent_id = deliveries.recipient_id AND o.until IS NULL AND m.seq <= ogm.joined_seq))`;

/**
 * Retire the active deliveries of group `groupId`'s messages that their
 * recipient can't read any more (from_join: at or before its joined_seq;
 * an agent also by its owner's place), as access lost: history only.
 */
export function retireUnreadableTx(c: Database, groupId: string, now: number): void {
  c.query(`${RETIRE_UNREADABLE} AND m.chat_id=?2)`).run(now, groupId);
}

/**
 * Retire the active deliveries of `principalId` for messages in group
 * `groupId`: on leaving the group, or on becoming a sponsor there.
 */
export function retireGroupDeliveries(
  c: Database,
  groupId: string,
  principalId: string,
  now: number,
): void {
  c.query(
    `UPDATE deliveries SET retired_at=?3, retired_reason='access_revoked', updated_at=?3
         WHERE recipient_id=?2 AND retired_at IS NULL AND state IN ('pending','delivered','read')
           AND message_id IN (SELECT id FROM messages WHERE chat_kind='group' AND chat_id=?1)`,
  ).run(groupId, principalId, now);
}

/**
 * Retire the active deliveries in group `groupId` of the agents owned by
 * principal `ownerId`, when the owner loses its place there: the owner's
 * rights bound the agents'.
 */
export function retireOwnedGroupDeliveries(
  c: Database,
  groupId: string,
  ownerId: string,
  now: number,
): void {
  c.query(
    `UPDATE deliveries SET retired_at=?3, retired_reason='access_revoked', updated_at=?3
         WHERE retired_at IS NULL AND state IN ('pending','delivered','read')
           AND recipient_id IN (SELECT o.agent_id FROM ownership o JOIN principals p
                                  ON p.account_id = o.owner_account_id
                                WHERE p.id=?2 AND o.until IS NULL)
           AND message_id IN (SELECT id FROM messages WHERE chat_kind='group' AND chat_id=?1)`,
  ).run(groupId, ownerId, now);
}
