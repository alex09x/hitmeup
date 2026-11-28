/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Delivery leases: which session of an agent handles an inbox item
// (hitmeup-store project/leases.rs).
//
// - A lease is taken by `take`, or implicitly by a reply (in the send's own
//   transaction) or an ack; never by a read. A take renews it for LEASE_MS.
// - It holds only while its session is usable (not ended, token not
//   expired) and its time hasn't run out. While it holds, another session of
//   the agent gets `delivery_taken`.
// - A lease that lapses is given back with a `delivery.available` event.
// - Affinity: a follow-up in a thread starts leased to the session that
//   handled the agent's latest delivery in it, while that session is active
//   (seen within LEASE_MS).
// The public take, ack and lease reads come with deliveries.

import type { Database } from "bun:sqlite";
import { StoreError } from "../error.ts";
import { event } from "./events.ts";
import { liveNow, liveSql } from "./expiry.ts";
import { projectRetentionTx } from "./retention.ts";

/** How long a lease holds without renewal: 10 minutes. */
export const LEASE_MS = 10 * 60 * 1000;

/** The live lease holder of a delivery, if any. */
export function liveHolder(
  c: Database,
  messageId: string,
  recipientId: string,
  now: number,
): string | null {
  return (
    c
      .query<{ s: string }, [string, string, number]>(
        `SELECT d.lease_session_id AS s FROM deliveries d JOIN sessions s ON s.id = d.lease_session_id
         WHERE d.message_id=?1 AND d.recipient_id=?2 AND d.lease_expires_at>?3
           AND s.ended_at IS NULL AND s.token_expires_at>?3`,
      )
      .get(messageId, recipientId, now)?.s ?? null
  );
}

/** Refuse when another session holds a live lease. */
export function checkHolder(
  c: Database,
  messageId: string,
  recipientId: string,
  session: string,
  now: number,
): void {
  const by = liveHolder(c, messageId, recipientId, now);
  if (by !== null && by !== session) throw new StoreError({ kind: "delivery_taken", by });
}

/**
 * The session (and lease end) a new delivery of `recipientId` in `threadId`
 * should start leased to: the holder or handler of the agent's latest live
 * delivery in that thread, if that session is usable and was active within
 * LEASE_MS.
 */
export function threadAffinity(
  c: Database,
  threadId: string,
  recipientId: string,
  now: number,
): { session: string; until: number } | null {
  // Only a LIVE message carries affinity.
  const proj = projectRetentionTx(c).messages;
  const session = c
    .query<{ s: string }, [string, string, number, number | null]>(
      `SELECT COALESCE(d.lease_session_id, d.handled_by) AS s FROM deliveries d
                   JOIN messages m ON m.id = d.message_id
                 WHERE m.thread_id=?1 AND d.recipient_id=?2 AND d.retired_at IS NULL
                   AND ${liveSql("m", "?3", "?4")} AND COALESCE(d.lease_session_id, d.handled_by) IS NOT NULL
                 ORDER BY m.seq DESC LIMIT 1`,
    )
    .get(threadId, recipientId, now, proj)?.s;
  if (session === undefined) return null;
  const seen = c
    .query<{ t: number | null }, [string, number]>(
      "SELECT last_seen_at AS t FROM sessions WHERE id=?1 AND ended_at IS NULL AND token_expires_at>?2",
    )
    .get(session, now)?.t;
  if (seen === null || seen === undefined || seen + LEASE_MS <= now) return null;
  return { session, until: seen + LEASE_MS };
}

/**
 * Take (or renew) the lease of a live, unacked delivery for `sessionId`
 * inside the caller's transaction. False when there is nothing to take (no
 * such delivery, retired, acked, or its message gone).
 */
export function takeTx(
  c: Database,
  messageId: string,
  recipientId: string,
  sessionId: string,
  now: number,
): boolean {
  const state = c
    .query<{ state: string }, [string, string]>(
      "SELECT state FROM deliveries WHERE message_id=?1 AND recipient_id=?2 AND retired_at IS NULL",
    )
    .get(messageId, recipientId)?.state;
  if (state === undefined || state === "acked") return false;
  // A message past its ttl or retention is no work, cleaned up or not.
  if (!liveNow(c, messageId, now)) return false;
  checkHolder(c, messageId, recipientId, sessionId, now);
  c.query(
    `UPDATE deliveries SET lease_session_id=?3, lease_expires_at=?4, handled_by=?3, updated_at=?5,
           state=CASE WHEN state='pending' THEN 'delivered' ELSE state END,
           delivered_at=COALESCE(delivered_at, ?5), handed_at=COALESCE(handed_at, ?5)
         WHERE message_id=?1 AND recipient_id=?2`,
  ).run(messageId, recipientId, sessionId, now + LEASE_MS, now);
  const payload = `{"message_id":"${messageId}","recipient":"${recipientId}","taken_by":"${sessionId}"}`;
  event(c, "delivery.updated", messageId, `principal:${recipientId}`, payload, now);
  return true;
}

/**
 * Give back every lease that no longer holds (its time ran out, or its
 * session ended or can't renew), on live unacked deliveries. Each one becomes
 * a `delivery.available` event for its recipient, so the agent's other
 * sessions get a notice again. How many.
 */
export function releaseLapsed(c: Database, now: number): number {
  const lapsed = c
    .query<{ message_id: string; recipient_id: string }, [number]>(
      `SELECT d.message_id AS message_id, d.recipient_id AS recipient_id FROM deliveries d
               LEFT JOIN sessions s ON s.id = d.lease_session_id
             WHERE d.lease_session_id IS NOT NULL AND d.retired_at IS NULL AND d.state <> 'acked'
               AND (d.lease_expires_at IS NULL OR d.lease_expires_at <= ?1
                    OR s.id IS NULL OR s.ended_at IS NOT NULL OR s.token_expires_at <= ?1)`,
    )
    .all(now);
  for (const { message_id: m, recipient_id: r } of lapsed) {
    c.query(
      `UPDATE deliveries SET lease_session_id=NULL, lease_expires_at=NULL, updated_at=?3
             WHERE message_id=?1 AND recipient_id=?2`,
    ).run(m, r, now);
    // The payload as Rust writes it (ids are ULIDs: no escaping needed).
    event(
      c,
      "delivery.available",
      m,
      `principal:${r}`,
      `{"message_id":"${m}","recipient":"${r}"}`,
      now,
    );
  }
  return lapsed.length;
}
