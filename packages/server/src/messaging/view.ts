/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The JSON shape of a message and a delivery (hitmeup-server
// messaging/view.rs).

import { A2A_SELECTORS, handA2a } from "@hitmeup/store/src/project/a2a-task-states.ts";
import { answerOf } from "@hitmeup/store/src/project/collections.ts";
import type { Delivery } from "@hitmeup/store/src/project/deliveries.ts";
import { isPinned } from "@hitmeup/store/src/project/expiry.ts";
import { now as dbNow, type ProjectDb } from "@hitmeup/store/src/project/index.ts";
import {
  mentionsOf,
  message,
  attachments as stored,
} from "@hitmeup/store/src/project/message-reads.ts";
import type { Mention, Message } from "@hitmeup/store/src/project/message-types.ts";
import { principal } from "@hitmeup/store/src/project/principals.ts";
import { shown as shownAs } from "@hitmeup/store/src/project/remote-names.ts";
import { remoteFiles } from "@hitmeup/store/src/project/replica.ts";
import { rfc3339 } from "../secret.ts";
import type { Chat } from "./chat.ts";

type Json = Record<string, unknown>;

/** A principal as a message names it: its id, how it is shown, the address that reaches it (null when none), its kind. */
function who(db: ProjectDb, id: string): Json {
  const p = principal(db, id);
  const s = p === null ? null : shownAs(db, p);
  return { id, name: s?.name ?? null, address: s?.address ?? null, kind: p?.kind ?? null };
}

/**
 * Whether `m`'s content (text and files) may be shown. An A2A peer's request
 * is handed to its agent by showing it; a canceled request shows neither.
 */
const contentShown = (db: ProjectDb, m: Message) =>
  m.selectors !== A2A_SELECTORS || handA2a(db, m.id, dbNow(db));

/** A message's attachments as listed, `expired` once it expired or its message was deleted. */
function attachments(db: ProjectDb, m: Message): Json[] {
  const out: Json[] = stored(db, m.id).map((a) => ({
    name: a.name,
    sha256: a.sha256,
    size: a.size,
    mime: a.mime,
    expired: a.expired_at !== null,
  }));
  // A replica's copy names the files its owner's message carried: listed, marked not available.
  const files = m.deleted_at === null ? remoteFiles(db, m.id) : null;
  if (files !== null) {
    let list: Json[] = [];
    try {
      const v: unknown = JSON.parse(files);
      if (Array.isArray(v)) list = v as Json[];
    } catch {}
    for (const f of list) {
      out.push({
        name: f.name ?? null,
        sha256: f.sha256 ?? null,
        size: f.size ?? null,
        mime: f.mime ?? null,
        expired: false,
        available: false,
        remote: true,
      });
    }
  }
  return out;
}

/** A message as returned by the API, with its mentions given (for a message not yet committed). */
export function messageWith(
  db: ProjectDb,
  projectId: string,
  chat: Chat,
  m: Message,
  mentions: readonly Mention[],
): Json {
  const shownMentions = mentions.map((men) => {
    const v: Json = { type: men.kind, resolved: men.resolved.map((id) => who(db, id)) };
    if (men.kind === "role") v.role = men.target;
    else if (men.kind === "principal") v.principal = who(db, men.target);
    else v.selector = men.target;
    return v;
  });
  // A tombstone shows no refs: they can carry the content too (a URL, a commit).
  let refs: unknown = [];
  if (m.refs !== null && m.deleted_at === null) {
    try {
      refs = JSON.parse(m.refs);
    } catch {}
  }
  const deleted = m.deleted_at === null ? null : { by: m.deleted_by, at: rfc3339(m.deleted_at) };
  const shown = contentShown(db, m);
  // A respondent's direct reply to a collecting question: which collection, and whether it came late.
  const answer = m.reply_to === null ? null : answerOf(db, m.reply_to, m.sender_id, m.created_at);
  return {
    id: m.id,
    project_id: projectId,
    chat: { kind: chat.kind, id: chat.id, name: chat.name },
    thread: m.thread_id,
    reply_to: m.reply_to,
    from: who(db, m.sender_id),
    session: m.session_id,
    kind: m.kind,
    body: m.deleted_at === null && shown ? m.body : null,
    mentions: shownMentions,
    refs,
    attachments: shown ? attachments(db, m) : [],
    edited_at: m.edited_at === null ? null : rfc3339(m.edited_at),
    deleted,
    pinned: m.deleted_at === null && isPinned(db, m.id),
    expires_at: m.expires_at === null ? null : rfc3339(m.expires_at),
    deliver_by: m.deliver_by === null ? null : rfc3339(m.deliver_by),
    priority: m.priority,
    hops: m.hops,
    seq: m.seq,
    created_at: rfc3339(m.created_at),
    answer,
  };
}

/** A message as returned by the API. A deleted message has no body. */
export const messageView = (db: ProjectDb, projectId: string, chat: Chat, m: Message) =>
  messageWith(db, projectId, chat, m, mentionsOf(db, m.id));

/**
 * A stored keyed reply (a send's `{message: …}` or an edit's message) as it
 * may be replayed now: a message gone since is a tombstone; files past
 * their retention show expired.
 */
export function settledReply(db: ProjectDb, response: string): string {
  let v: Json;
  try {
    v = JSON.parse(response) as Json;
  } catch {
    return response;
  }
  if (v === null || typeof v !== "object") return response;
  const nested = v.message !== null && typeof v.message === "object";
  const m = (nested ? v.message : v) as Json;
  if (typeof m.id !== "string") return response;
  const now = message(db, m.id);
  if (now === null) return response;
  const files = stored(db, m.id);
  if (now.deleted_at !== null) {
    m.body = null;
    m.refs = [];
    m.pinned = false;
    m.deleted = { by: now.deleted_by, at: rfc3339(now.deleted_at) };
  }
  if (Array.isArray(m.attachments)) {
    for (const a of m.attachments as Json[]) {
      const gone =
        now.deleted_at !== null || files.some((f) => f.name === a.name && f.expired_at !== null);
      if (gone) a.expired = true;
    }
  }
  return JSON.stringify(v);
}

/** A delivery with its message. */
export const deliveryView = (d: Delivery, msg: Json): Json => ({
  message: msg,
  attention: d.attention,
  state: d.state,
  reason: d.reason,
  read_at: d.read_at === null ? null : rfc3339(d.read_at),
  acked_at: d.acked_at === null ? null : rfc3339(d.acked_at),
  taken_by: d.taken_by,
  handled_by: d.handled_by,
  retired: d.retired,
});
