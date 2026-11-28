/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The authority's outbox of DM copies (hitmeup-store
// project/fed_dm_outbox.rs). Each entry's outbox id is its POSITION: the
// peer applies a DM's entries in order and ignores an older one arriving
// late. Entries go out per DM in order (the next only after the one before
// was acknowledged), DMs side by side and fairly (a failing entry waits
// longer each time, at least what the peer asked); what a revoked link no
// longer carries is dropped. A creation exports only a message still live
// and carries its expiry.

import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { transaction } from "../tx.ts";
import { liveNow } from "./expiry.ts";
import { canon } from "./group-log.ts";
import type { ProjectDb } from "./index.ts";
import { retryWait } from "./proposal-sends.ts";

/** One entry to push. */
export interface Pending {
  pos: number;
  thread_id: string;
  message_id: string;
  kind: string;
}

/**
 * What the authority pushes for outbox entry `p` at `now`: `{to, member:
 * {id, name}, pos, entry}` with `to` the peer's member (its id there),
 * `member` this side's, and `entry` the change (`created` with the message,
 * every principal canonical, its expiry; or `deleted`). Null if the DM is
 * gone, or a creation's message is no longer live (its deletion is sent
 * instead).
 */
export function dmPush(db: ProjectDb, p: Pending, now: number): string | null {
  const sender = canon("p");
  // One snapshot: the retention decision and the payload agree.
  return read(db, (r) =>
    transaction(r, "DEFERRED", (c) => {
      let entry: string | null;
      if (p.kind === "deleted") {
        // The proposal it came from, if any: the peer settles its own
        // submission by it even when it never saw the message.
        entry =
          c
            .query<{ e: string }, [string]>(
              `SELECT json_object('kind', 'deleted', 'message_id', ?1,
                       'proposal', (SELECT proposal_op FROM messages WHERE id=?1)) AS e`,
            )
            .get(p.message_id)?.e ?? null;
      } else if (!liveNow(c, p.message_id, now)) {
        entry = null;
      } else {
        entry =
          c
            .query<{ e: string }, [string, string]>(
              `SELECT json_object('kind', 'created', 'message', json_object('id', m.id,
                           'thread_id', m.thread_id, 'reply_to', m.reply_to, 'sender', json(${sender}),
                           'sender_kind', p.kind, 'kind', m.kind, 'body', m.body, 'priority', m.priority, 'hops', m.hops,
                           'created_at', m.created_at, 'expires_at', m.expires_at, 'proposal', m.proposal_op)) AS e
                         FROM messages m JOIN principals p ON p.id = m.sender_id
                         WHERE m.id=?1 AND m.chat_id=?2 AND m.deleted_at IS NULL`,
            )
            .get(p.message_id, p.thread_id)?.e ?? null;
      }
      if (entry === null) return null;
      // Only over the link instance it was queued under, still active.
      return (
        c
          .query<{ push: string }, [string, string, number]>(
            `SELECT json_object('to', rp.remote_principal_id,
                       'member', json_object('id', lp.id, 'name', lp.name), 'pos', ?3, 'entry', json(?2)) AS push
                     FROM fed_dms d JOIN principals rp ON rp.id = d.remote_member
                     JOIN principals lp ON lp.id = d.local_member
                     JOIN fed_dm_outbox o ON o.id = ?3 AND o.link_id = d.link_id
                     JOIN links l ON l.id = d.link_id AND l.state = 'active'
                     WHERE d.thread_id=?1`,
          )
          .get(p.thread_id, entry, p.pos)?.push ?? null
      );
    }),
  );
}

/** The entries due at `now`: the first unsent one of each DM (later ones wait for it), the earliest due first, at most `limit`. */
export function dmOutboxPending(db: ProjectDb, limit: number, now: number): Pending[] {
  return read(db, (c) =>
    c
      .query<Pending, [number, number]>(
        `SELECT o.id AS pos, o.thread_id AS thread_id, o.message_id AS message_id, o.kind AS kind
                 FROM fed_dm_outbox o
                 WHERE o.sent_at IS NULL AND o.dropped_at IS NULL AND o.next_attempt_at <= ?2
                   AND o.id = (SELECT MIN(f.id) FROM fed_dm_outbox f WHERE f.thread_id = o.thread_id
                                 AND f.sent_at IS NULL AND f.dropped_at IS NULL)
                 ORDER BY o.next_attempt_at, o.id LIMIT ?1`,
      )
      .all(Math.max(limit, 1), now),
  );
}

/**
 * Drop the unsent entries whose link instance (the one they were queued
 * under) is no longer active or no longer the DM's: that link will never
 * carry them, and no later one may; how many.
 */
export function dmOutboxDropInactive(db: ProjectDb, now: number): number {
  return write(
    db,
    (c) =>
      c
        .query(
          `UPDATE fed_dm_outbox SET dropped_at=?1
                 WHERE sent_at IS NULL AND dropped_at IS NULL AND (
                   link_id IS NULL
                   OR NOT EXISTS (SELECT 1 FROM links l WHERE l.id = fed_dm_outbox.link_id AND l.state = 'active')
                   OR link_id <> (SELECT d.link_id FROM fed_dms d WHERE d.thread_id = fed_dm_outbox.thread_id))`,
        )
        .run(now).changes,
  );
}

/** Entry `pos` was acknowledged (or settled without a push). */
export function dmOutboxSent(db: ProjectDb, pos: number, now: number): void {
  write(db, (c) => {
    c.query("UPDATE fed_dm_outbox SET sent_at=?2, last_error=NULL WHERE id=?1").run(pos, now);
  });
}

/**
 * A failed attempt to push entry `pos` (`error`; the peer asked to wait
 * `askedMs`): it is tried again later, and its DM's later entries wait.
 */
export function dmOutboxFailed(
  db: ProjectDb,
  pos: number,
  error: string,
  askedMs: number | null,
  now: number,
): void {
  write(db, (c) => {
    const e = c
      .query<{ attempts: number }, [number]>("SELECT attempts FROM fed_dm_outbox WHERE id=?1")
      .get(pos);
    // As rusqlite's query_row: no row is a database error, not not_found.
    if (e === null) throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
    c.query(
      "UPDATE fed_dm_outbox SET attempts = attempts + 1, last_error=?2, next_attempt_at=?3 WHERE id=?1",
    ).run(pos, error, now + retryWait(e.attempts, askedMs));
  });
}
