/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Deliveries of messages to their recipients (hitmeup-store
// project/deliveries.rs). For now what ending a group seat needs: retiring
// what the seat received; the rest of the module comes with messages.

import type { Database } from "bun:sqlite";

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
