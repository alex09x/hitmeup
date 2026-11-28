/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Retention: how long messages and their files are kept (hitmeup-store
// project/retention.rs).
//
// - Levels: project (meta; messages forever, attachments 90 days by default)
//   → chat (a group or a DM thread; can only shorten) → one message
//   (`expires_at`, the sender's ttl).
// - A pin exempts a message from chat and project retention, never from its
//   sender's ttl. Attachments never outlive their message.
// - Expiry deletes a message (a tombstone by `retention` stays as the
//   thread's marker) and expires files (their bytes are collected).

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { event } from "./events.ts";
import { fileLiveSql, liveSql } from "./expiry.ts";
import { type ProjectDb, setSetting } from "./index.ts";
import { LOCAL } from "./principals.ts";

/** A retention: ms, or null for forever. */
export type Lifetime = number | null;

/** The shortest of two lifetimes (forever is the longest). */
export function shortest(a: Lifetime, b: Lifetime): Lifetime {
  if (a !== null && b !== null) return Math.min(a, b);
  return a ?? b;
}

/** Default retention of messages: forever. */
export const DEFAULT_MESSAGES: Lifetime = null;
/** Default retention of attachments: 90 days. */
export const DEFAULT_ATTACHMENTS: Lifetime = 90 * 86_400_000;

export { BY_RETENTION } from "./group-log.ts";

/** Retention values: messages and attachments. */
export interface Retention {
  messages: Lifetime;
  attachments: Lifetime;
}

/** A stored value, as Rust's `parse::<i64>().ok().or(default)` reads it. */
function stored(v: string | null, fallback: Lifetime): Lifetime {
  if (v === null) return fallback;
  if (v === "forever") return null;
  return /^[+-]?\d+$/.test(v) ? Number(v) : fallback;
}

const store = (l: Lifetime) => (l === null ? "forever" : String(l));

const metaValue = (c: Database, key: string) =>
  c.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key=?1").get(key)?.value ??
  null;

/**
 * The project's retention, read on `c` (inside a caller's transaction, so a
 * decision and the policy it uses are one snapshot).
 */
export function projectRetentionTx(c: Database): Retention {
  return {
    messages: stored(metaValue(c, "retention.messages"), DEFAULT_MESSAGES),
    attachments: stored(metaValue(c, "retention.attachments"), DEFAULT_ATTACHMENTS),
  };
}

/** The project's retention. */
export function projectRetention(db: ProjectDb): Retention {
  return read(db, projectRetentionTx);
}

/** Set the project's retention (the caller checks the rights). */
export function setProjectRetention(db: ProjectDb, r: Retention): void {
  setSetting(db, "retention.messages", store(r.messages));
  setSetting(db, "retention.attachments", store(r.attachments));
}

type ChatOwn = { messages_ms: number | null; attachments_ms: number | null };

const chatOwnTx = (c: Database, kind: string, id: string): ChatOwn =>
  c
    .query<ChatOwn, [string, string]>(
      "SELECT messages_ms, attachments_ms FROM chat_retention WHERE chat_kind=?1 AND chat_id=?2",
    )
    .get(kind, id) ?? { messages_ms: null, attachments_ms: null };

/** What a chat sets itself (null = inherits). */
export function chatRetention(db: ProjectDb, kind: string, id: string): ChatOwn {
  return read(db, (c) => chatOwnTx(c, kind, id));
}

function putChatTx(
  c: Database,
  kind: string,
  id: string,
  own: ChatOwn,
  by: string,
  now: number,
): void {
  c.query(
    `INSERT INTO chat_retention(chat_kind, chat_id, messages_ms, attachments_ms, set_by, set_at)
                 VALUES (?1,?2,?3,?4,?5,?6)
                 ON CONFLICT(chat_kind, chat_id) DO UPDATE SET messages_ms=excluded.messages_ms,
                   attachments_ms=excluded.attachments_ms, set_by=excluded.set_by, set_at=excluded.set_at`,
  ).run(kind, id, own.messages_ms, own.attachments_ms, by, now);
}

/** Set a chat's own values (null inherits). The caller checks the rights. */
export function setChatRetention(
  db: ProjectDb,
  kind: string,
  id: string,
  own: ChatOwn,
  by: string,
  now: number,
): void {
  write(db, (c) => putChatTx(c, kind, id, own, by, now));
}

/**
 * Set the project's retention: each given field replaces its value (undefined
 * leaves it); read, checked and written in one transaction. `may` decides
 * with the actor's CURRENT state inside it.
 */
export function updateProjectRetention(
  db: ProjectDb,
  change: { messages?: Lifetime; attachments?: Lifetime },
  may: (c: Database) => boolean,
): Retention {
  return write(db, (c) =>
    immediate(c, (tx) => {
      if (!may(tx)) throw new StoreError({ kind: "forbidden" });
      const r = projectRetentionTx(tx);
      if (change.messages !== undefined) r.messages = change.messages;
      if (change.attachments !== undefined) r.attachments = change.attachments;
      const put = tx.query(
        "INSERT INTO meta(key, value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      );
      put.run("retention.messages", store(r.messages));
      put.run("retention.attachments", store(r.attachments));
      return r;
    }),
  );
}

/**
 * Set a chat's own values: each given field replaces its value (null
 * inherits; undefined leaves it); read, checked (`check` gets the project's
 * retention and the result, with the actor's CURRENT state) and written in
 * one transaction.
 */
export function updateChatRetention(
  db: ProjectDb,
  kind: string,
  id: string,
  change: { messages?: number | null; attachments?: number | null },
  by: string,
  now: number,
  check: (c: Database, project: Retention, own: ChatOwn) => void,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      const project = projectRetentionTx(tx);
      const own = chatOwnTx(tx, kind, id);
      if (change.messages !== undefined) own.messages_ms = change.messages;
      if (change.attachments !== undefined) own.attachments_ms = change.attachments;
      check(tx, project, own);
      putChatTx(tx, kind, id, own, by, now);
    }),
  );
}

/** The effective retention of a chat: the shortest of its own and the project's. */
export function effectiveRetention(db: ProjectDb, kind: string, id: string): Retention {
  const p = projectRetention(db);
  const own = chatRetention(db, kind, id);
  return {
    messages: shortest(p.messages, own.messages_ms),
    attachments: shortest(p.attachments, own.attachments_ms),
  };
}

/** Messages gone at `now` that the cleanup hasn't removed yet (at most `limit`). */
export function expiredMessages(db: ProjectDb, now: number, limit: number): string[] {
  const p = projectRetention(db);
  return read(db, (c) =>
    c
      .query<{ id: string }, [number, number | null, number]>(
        `SELECT m.id AS id FROM messages m WHERE m.deleted_at IS NULL AND NOT ${liveSql("m", "?1", "?2")}
                 ORDER BY m.seq LIMIT ?3`,
      )
      .all(now, p.messages, limit)
      .map((r) => r.id),
  );
}

/**
 * Expire the files of live messages whose attachment retention ran out (at
 * most `limit`), with a `message.updated` event per message so streams learn
 * it; how many files.
 */
export function expireAttachments(db: ProjectDb, now: number, limit: number): number {
  return write(db, (c) =>
    immediate(c, (tx) => {
      // The policy as of this transaction (an extension wins).
      const p = projectRetentionTx(tx);
      const rows = tx
        .query<
          { rowid: number; mid: string; kind: string; chat: string },
          [number, number | null, number | null, number]
        >(
          `SELECT a.rowid AS rowid, m.id AS mid, m.chat_kind AS kind, m.chat_id AS chat
                     FROM attachments a JOIN messages m ON m.id=a.message_id
                     WHERE a.expired_at IS NULL AND m.deleted_at IS NULL AND NOT ${fileLiveSql("a", "m", "?1", "?2", "?3")}
                     LIMIT ?4`,
        )
        .all(now, p.messages, p.attachments, limit);
      const told = new Set<string>();
      for (const { rowid, mid, kind, chat } of rows) {
        tx.query("UPDATE attachments SET expired_at=?2 WHERE rowid=?1").run(rowid, now);
        if (!told.has(mid)) {
          told.add(mid);
          const payload = `{"message_id":"${mid}","attachments":"expired"}`;
          event(tx, "message.updated", mid, `${kind}:${chat}`, payload, now);
        }
      }
      return rows.length;
    }),
  );
}

/** How many messages of a chat are gone at `now` and wait for the cleanup. */
export function wouldExpire(db: ProjectDb, kind: string, id: string, now: number): number {
  const p = projectRetention(db);
  return read(
    db,
    (c) =>
      c
        .query<{ n: number }, [string, string, number, number | null]>(
          `SELECT COUNT(*) AS n FROM messages m WHERE m.chat_kind=?1 AND m.chat_id=?2
                       AND m.deleted_at IS NULL AND NOT ${liveSql("m", "?3", "?4")}`,
        )
        .get(kind, id, now, p.messages)?.n ?? 0,
  );
}

/** Inside a retention update: the role and kind of principal `id` now. */
export function roleNow(c: Database, id: string): { role: string; kind: string } | null {
  return c
    .query<{ role: string; kind: string }, [string]>(
      `SELECT role, kind FROM principals WHERE id=?1 AND removed_at IS NULL AND ${LOCAL}`,
    )
    .get(id);
}

/**
 * Inside a retention update: whether person `me` may set the retention of
 * chat `kind`/`id` now: a DM's participant; for #all (`builtin`) a project
 * admin; for a group a project admin or the group's admin.
 */
export function maySetChatNow(
  c: Database,
  me: string,
  kind: string,
  id: string,
  builtin: boolean,
): boolean {
  const now = roleNow(c, me);
  if (now === null || now.kind !== "human") return false;
  const admin = now.role === "owner" || now.role === "admin";
  if (kind === "dm") {
    return (
      c
        .query("SELECT 1 FROM dm_threads WHERE id=?1 AND instr(participants, ?2) > 0")
        .get(id, me) !== null
    );
  }
  if (builtin) return admin;
  return (
    admin ||
    c
      .query(
        `SELECT 1 FROM group_members WHERE group_id=?1 AND principal_id=?2
                       AND left_at IS NULL AND role='admin'`,
      )
      .get(id, me) !== null
  );
}
