/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lease operations of an agent session on its deliveries (hitmeup-store
// project/leases.rs, ProjectDb methods); the rules are in leases.ts.

import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { type Delivery, delivery } from "./deliveries.ts";
import { liveNow } from "./expiry.ts";
import type { ProjectDb } from "./index.ts";
import { releaseLapsed, takeTx } from "./leases.ts";

/**
 * Take (or renew) the lease of a delivery for `sessionId`. `not_found` for
 * no such delivery, a retired one, or one whose message is gone;
 * `delivery_taken` while another session holds it. An acked delivery is
 * done: it is returned unchanged.
 */
export function takeDelivery(
  db: ProjectDb,
  messageId: string,
  recipientId: string,
  sessionId: string,
  now: number,
): Delivery {
  write(db, (c) =>
    immediate(c, (tx) => {
      const live = tx
        .query(
          "SELECT 1 FROM deliveries WHERE message_id=?1 AND recipient_id=?2 AND retired_at IS NULL",
        )
        .get(messageId, recipientId);
      if (live === null || !liveNow(tx, messageId, now))
        throw new StoreError({ kind: "not_found" });
      takeTx(tx, messageId, recipientId, sessionId, now);
    }),
  );
  const d = delivery(db, messageId, recipientId);
  if (d === null) throw new StoreError({ kind: "not_found" });
  return d;
}

/** Give back lapsed leases; how many. */
export function releaseLapsedLeases(db: ProjectDb, now: number): number {
  return write(db, (c) => immediate(c, (tx) => releaseLapsed(tx, now)));
}

/** Note activity of an agent session (at most once a minute). */
export function touchSession(db: ProjectDb, sessionId: string, now: number): void {
  write(db, (c) =>
    c
      .query(
        `UPDATE sessions SET last_seen_at=?2
                 WHERE id=?1 AND (last_seen_at IS NULL OR last_seen_at < ?2 - 60000)`,
      )
      .run(sessionId, now),
  );
}
