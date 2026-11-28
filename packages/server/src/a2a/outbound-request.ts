/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An outbound A2A request, frozen before its first send (hitmeup-server
// a2a/outbound_request.rs): its text, file references, the DM's remote
// context, the open remote task it continues and its hops. Every try sends
// exactly that record.

import type { OutEntry } from "@hitmeup/store/src/project/a2a-outbox.ts";
import {
  a2aOut,
  a2aOutFreeze,
  a2aRemoteContext,
} from "@hitmeup/store/src/project/a2a-outbox-state.ts";
import { readyBlob } from "@hitmeup/store/src/project/blobs.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { attachments, message } from "@hitmeup/store/src/project/message-reads.ts";
import { readAll } from "../blob-io.ts";

type Json = Record<string, unknown>;

const parse = (s: string): Json | null => {
  try {
    return JSON.parse(s) as Json;
  } catch {
    return null;
  }
};

/** Entry `e`'s request, frozen at its first send (null: its message is gone before that). */
export function frozen(db: ProjectDb, e: OutEntry): Json | null {
  if (e.request !== null) return parse(e.request);
  const m = message(db, e.message_id);
  if (m === null || m.deleted_at !== null) return null;
  const files = attachments(db, m.id)
    .filter((a) => a.expired_at === null)
    .map((a) => ({ sha256: a.sha256, name: a.name, mime: a.mime }));
  const r: Json = { text: m.body ?? "", files, hops: m.hops };
  const ctx = a2aRemoteContext(db, e.thread_id);
  if (ctx !== null) r.contextId = ctx;
  // A reply to the remote's answer continues that answer's open task.
  const parent = m.reply_to === null ? null : message(db, m.reply_to);
  if (parent !== null && parent.sender_id === e.remote_id && parent.reply_to !== null) {
    const prev = a2aOut(db, parent.reply_to);
    if (prev !== null && prev.state === "accepted" && prev.remote_task_id !== null)
      r.taskId = prev.remote_task_id;
  }
  // Not frozen when the message went meanwhile (null).
  const kept = a2aOutFreeze(db, e.message_id, JSON.stringify(r));
  return kept === null ? null : parse(kept);
}

/**
 * The SendMessage params of frozen request `r` of entry `e`; `{why}` if it
 * can no longer be sent as it was (its message deleted, a file no longer a
 * live attachment of it: its bytes may still be kept for another reason).
 */
export function params(db: ProjectDb, e: OutEntry, r: Json): { ok: Json } | { why: string } {
  const m = message(db, e.message_id);
  if (r.erased === true || m === null || m.deleted_at !== null)
    return { why: "the message is gone" };
  // Its attachments as they are now (expiry settled).
  const live = attachments(db, e.message_id);
  const parts: Json[] = [];
  if (typeof r.text === "string" && r.text !== "") parts.push({ text: r.text });
  for (const f of (Array.isArray(r.files) ? r.files : []) as Json[]) {
    const sha = typeof f.sha256 === "string" ? f.sha256 : "";
    const attached = live.some(
      (a) => a.expired_at === null && a.sha256 === sha && f.name === a.name,
    );
    const blob = attached ? readyBlob(db, sha) : null;
    if (blob === null)
      return { why: `the file ${JSON.stringify(f.name ?? null)} is no longer kept` };
    const raw = Buffer.from(readAll(db, blob)).toString("base64");
    parts.push({ raw, filename: f.name ?? null, mediaType: f.mime ?? null });
  }
  const msg: Json = {
    messageId: e.message_id,
    role: "ROLE_USER",
    parts,
    metadata: { "hitmeup.hops": r.hops ?? null },
  };
  for (const k of ["contextId", "taskId"]) if (typeof r[k] === "string") msg[k] = r[k];
  return { ok: { message: msg, configuration: { returnImmediately: true } } };
}
