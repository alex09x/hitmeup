/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Reading messages and DM threads (hitmeup-store project/messages.rs).
// Every read applies expiry: a message past its retention reads as a
// tombstone, its files as expired, whether or not the cleanup ran.

import type { Database } from "bun:sqlite";
import { ulid } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { dmMembersTx } from "./chat-list.ts";
import { filesGoneAt, settle } from "./expiry.ts";
import { now as clockNow, type ProjectDb } from "./index.ts";
import { type Attachment, MESSAGE_COLS, type Mention, type Message } from "./message-types.ts";

/** A JSON list of ids as Rust writes it (quotes dropped from each). */
export function jsonList(ids: readonly string[]): string {
  return `[${ids.map((i) => `"${i.replaceAll('"', "")}"`).join(",")}]`;
}

/** The ids of a stored list; a DM kept by another project tags its key (`[..]#authority/thread`). */
export function parseList(s: string): string[] {
  const head = s.split("#")[0] ?? "";
  return head
    .replace(/^[[\]]+|[[\]]+$/g, "")
    .split(",")
    .map((x) => x.trim().replace(/^"+|"+$/g, ""))
    .filter((x) => x !== "");
}

const key = (participants: readonly string[]) => jsonList([...new Set(participants)].sort());

/** The DM thread with exactly these participants, created if needed, in the caller's transaction. */
export function dmThreadTx(c: Database, participants: readonly string[], now: number): string {
  const ids = [...new Set(participants)].sort();
  if (ids.length < 2) {
    throw new StoreError({ kind: "invalid", message: "a DM needs two or more participants" });
  }
  const k = jsonList(ids);
  const found = c
    .query<{ id: string }, [string]>("SELECT id FROM dm_threads WHERE participants=?1")
    .get(k);
  if (found !== null) return found.id;
  const id = ulid();
  c.query("INSERT INTO dm_threads(id, participants, created_at) VALUES (?1,?2,?3)").run(id, k, now);
  dmMembersTx(c, id, ids);
  return id;
}

/** The DM thread with exactly these participants, created if needed. */
export function dmThread(db: ProjectDb, participants: readonly string[], now: number): string {
  return write(db, (c) => immediate(c, (tx) => dmThreadTx(tx, participants, now)));
}

/** The DM thread with exactly these participants, if one exists (never started). */
export function findDmThread(db: ProjectDb, participants: readonly string[]): string | null {
  return read(
    db,
    (c) =>
      c
        .query<{ id: string }, [string]>("SELECT id FROM dm_threads WHERE participants=?1")
        .get(key(participants))?.id ?? null,
  );
}

/** Participants of a DM thread. */
export function dmParticipants(db: ProjectDb, id: string): string[] | null {
  const raw = read(
    db,
    (c) =>
      c
        .query<{ p: string }, [string]>("SELECT participants AS p FROM dm_threads WHERE id=?1")
        .get(id)?.p ?? null,
  );
  return raw === null ? null : parseList(raw);
}

/** A message by id, as stored. */
export function messageRaw(db: ProjectDb, id: string): Message | null {
  return read(db, (c) =>
    c.query<Message, [string]>(`SELECT ${MESSAGE_COLS} FROM messages WHERE id=?1`).get(id),
  );
}

/** A message by id, as it may be seen now (expiry applied). */
export function message(db: ProjectDb, id: string): Message | null {
  const m = messageRaw(db, id);
  return m === null ? null : settle(db, m);
}

/**
 * A message's attachments, in order; files past their retention (or of a
 * message gone) read as expired, whether or not the cleanup ran.
 */
export function attachments(db: ProjectDb, messageId: string): Attachment[] {
  const v = read(db, (c) =>
    c
      .query<Attachment, [string]>(
        "SELECT name, sha256, size, mime, expired_at FROM attachments WHERE message_id=?1 ORDER BY idx",
      )
      .all(messageId),
  );
  if (v.length === 0) return v;
  const m = messageRaw(db, messageId);
  const t = m === null ? null : filesGoneAt(db, m);
  if (t === null || t > clockNow(db)) return v;
  return v.map((a) => (a.expired_at === null ? { ...a, expired_at: t } : a));
}

/** The newest `limit` messages of a chat with seq below `before`, oldest first. */
export function chatMessages(
  db: ProjectDb,
  chatKind: string,
  chatId: string,
  before: number | null,
  limit: number,
): Message[] {
  const v = read(db, (c) =>
    c
      .query<Message, [string, string, number, number]>(
        `SELECT ${MESSAGE_COLS} FROM messages WHERE chat_kind=?1 AND chat_id=?2 AND seq < ?3
                 ORDER BY seq DESC LIMIT ?4`,
      )
      .all(chatKind, chatId, before ?? Number.MAX_SAFE_INTEGER, limit),
  );
  return v.reverse().map((m) => settle(db, m));
}

/** Messages of a thread, oldest first (expiry applied). */
export function threadMessages(db: ProjectDb, threadId: string): Message[] {
  return read(db, (c) =>
    c
      .query<Message, [string]>(
        `SELECT ${MESSAGE_COLS} FROM messages WHERE thread_id=?1 ORDER BY seq`,
      )
      .all(threadId),
  ).map((m) => settle(db, m));
}

/** Mentions of a message with their frozen resolution. */
export function mentionsOf(db: ProjectDb, messageId: string): Mention[] {
  return read(db, (c) => {
    const targets = c.query<{ p: string }, [string, string, string]>(
      "SELECT principal_id AS p FROM mention_targets WHERE message_id=?1 AND kind=?2 AND target=?3 ORDER BY principal_id",
    );
    return c
      .query<{ kind: string; target: string }, [string]>(
        "SELECT kind, target FROM mentions WHERE message_id=?1 ORDER BY kind, target",
      )
      .all(messageId)
      .map(({ kind, target }) => ({
        kind,
        target,
        resolved: targets.all(messageId, kind, target).map((r) => r.p),
      }));
  });
}
