/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Held imported wakes (hitmeup-store project/held_wakes.rs): a copy from
// another project's log (a replica, a DM kept elsewhere) is always made, so
// the log keeps applying; a wake that doesn't fit its recipient's inbox (or
// would pass wakes already held) is HELD, passive for now, and becomes the
// wake it was when room frees, in order (promoteHeldWakes).

import type { Database } from "bun:sqlite";
import { write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { event } from "./events.ts";
import type { ProjectDb } from "./index.ts";
import { inboxFullTx } from "./messages.ts";

/**
 * This project's inbox limits for imported wakes (as for its own sends):
 * active wakes per member, and the extra room urgent messages get
 * (replica_apply.rs ImportLimits).
 */
export interface ImportLimits {
  inbox_wake: number;
  urgent_reserve: number;
}

/** No limit. */
export const NO_IMPORT_LIMITS: ImportLimits = {
  inbox_wake: Number.POSITIVE_INFINITY,
  urgent_reserve: 0,
};

const slotsFor = (urgent: boolean, l: ImportLimits) =>
  urgent ? l.inbox_wake + l.urgent_reserve : l.inbox_wake;

/**
 * Hold the wakes of imported message `id` whose recipient's inbox is full
 * (or that would pass wakes already held for it): passive now, promoted
 * later in order (promoteHeldTx).
 */
export function holdFullWakesTx(
  tx: Database,
  id: string,
  urgent: boolean,
  limits: ImportLimits,
  now: number,
): void {
  const slots = slotsFor(urgent, limits);
  const woken = tx
    .query<{ r: string }, [string]>(
      "SELECT recipient_id AS r FROM deliveries WHERE message_id=?1 AND attention='wake'",
    )
    .all(id);
  const queued = tx.query(
    `SELECT 1 FROM deliveries WHERE recipient_id=?1 AND held_reason IS NOT NULL
               AND retired_at IS NULL AND state IN ('pending','delivered','read')`,
  );
  for (const { r } of woken) {
    if (queued.get(r) !== null || inboxFullTx(tx, r, slots, now, id)) {
      tx.query(
        `UPDATE deliveries SET attention='passive', held_reason=COALESCE(reason, 'held'), reason=NULL
                 WHERE message_id=?1 AND recipient_id=?2`,
      ).run(id, r);
    }
  }
}

/**
 * Promote held wakes whose recipient has room now (oldest first; one still
 * waiting holds back the later ones of the same recipient), inside the
 * caller's transaction; each becomes the wake it was, with a
 * `delivery.updated` and a `delivery.available` event (a notice on its
 * recipient's inbox stream). How many.
 */
export function promoteHeldTx(tx: Database, limits: ImportLimits, now: number): number {
  const held = tx
    .query<{ m: string; r: string; priority: string }, []>(
      `SELECT d.message_id AS m, d.recipient_id AS r, m.priority AS priority
             FROM deliveries d JOIN messages m ON m.id = d.message_id
             WHERE d.held_reason IS NOT NULL AND d.retired_at IS NULL AND m.deleted_at IS NULL
               AND d.state IN ('pending','delivered','read')
             ORDER BY m.seq`,
    )
    .all();
  const waiting = new Set<string>();
  let n = 0;
  for (const { m, r, priority } of held) {
    if (waiting.has(r)) continue;
    if (inboxFullTx(tx, r, slotsFor(priority === "urgent", limits), now, null)) {
      waiting.add(r);
      continue;
    }
    tx.query(
      `UPDATE deliveries SET attention='wake', reason=NULLIF(held_reason, 'held'), held_reason=NULL,
               updated_at=?3 WHERE message_id=?1 AND recipient_id=?2`,
    ).run(m, r, now);
    const to = `principal:${r}`;
    event(
      tx,
      "delivery.updated",
      m,
      to,
      `{"message_id":"${m}","recipient":"${r}","attention":"wake"}`,
      now,
    );
    // Work now: a connected inbox is told (a notice), as for a lapsed lease;
    // its message.created may have passed while it was passive.
    event(tx, "delivery.available", m, to, `{"message_id":"${m}","recipient":"${r}"}`, now);
    n += 1;
  }
  return n;
}

/**
 * Promote imported wakes held for a full inbox whose recipient has room now
 * under `limits` (oldest first); how many (replica_apply.rs
 * promote_held_wakes).
 */
export function promoteHeldWakes(db: ProjectDb, limits: ImportLimits, now: number): number {
  return write(db, (c) => immediate(c, (tx) => promoteHeldTx(tx, limits, now)));
}
