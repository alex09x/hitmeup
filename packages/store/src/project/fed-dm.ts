/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// DMs across a link (hitmeup-store project/fed_dm.rs). For now what every
// DM's events need: at the authority, queuing a creation or deletion for the
// peer; the rest of the module comes with federation.

import type { Database } from "bun:sqlite";

/** The DM events queued for the peer, and their outbox kind. */
const QUEUED = new Map([
  ["message.created", "created"],
  ["message.deleted", "deleted"],
]);

/**
 * Called by the event log for a DM's events: at the authority, a creation or
 * deletion in a DM across a link is queued for the peer, in the same
 * transaction. A DM with no link (fed_dms row) queues nothing.
 */
export function onDmEvent(
  c: Database,
  thread: string,
  kind: string,
  messageId: string,
  at: number,
): void {
  const what = QUEUED.get(kind);
  if (what === undefined) return;
  c.query(
    `INSERT OR IGNORE INTO fed_dm_outbox(thread_id, message_id, kind, created_at, link_id)
         SELECT thread_id, ?2, ?3, ?4, link_id FROM fed_dms
         WHERE thread_id=?1 AND authority_project_id = (SELECT value FROM meta WHERE key='project_id')`,
  ).run(thread, messageId, what, at);
}
