/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Delivery leases of agent sessions (hitmeup-store project/leases.rs). For
// now giving back the leases that no longer hold; taking one comes with
// deliveries.

import type { Database } from "bun:sqlite";
import { event } from "./events.ts";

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
