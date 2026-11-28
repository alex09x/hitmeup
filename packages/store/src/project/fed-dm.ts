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
// DM's events need (at the authority, queuing a creation or deletion for the
// peer) and the remote principals copies name; the rest of the module comes
// with federation.

import type { Database } from "bun:sqlite";
import { ulid } from "@hitmeup/proto";
import { insertForeignTx, type Principal } from "./principals.ts";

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

/** The remote principal for (`project`, `id`), made if new, inside the caller's transaction. */
export function remoteTx(c: Database, project: string, id: string, now: number): string {
  const found = c
    .query<{ id: string }, [string, string]>(
      "SELECT id FROM principals WHERE kind='remote' AND remote_project_id=?1 AND remote_principal_id=?2",
    )
    .get(project, id);
  if (found !== null) return found.id;
  const p: Principal = {
    id: ulid(),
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
  };
  insertForeignTx(c, p, [project, id]);
  return p.id;
}
