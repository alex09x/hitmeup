/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A remote A2A agent's answer, as a message here (hitmeup-server
// a2a/outbound_import.rs): from the remote's principal, into the request's
// DM, replying to the request; each key once (`msg:<id>`,
// `artifact:["<task>","<id>"]`, our own `notice:<request>`).
// - What is kept is chosen first (outbound-plan.ts).
// - A URL file is fetched through the egress policy, only while the entry
//   waits for a live remote, within the server's room for buffers held until
//   its bytes are stored (one buffered at a time), with the remote's token
//   only on the remote's own origin. Files are stored as the remote's
//   uploads.
// - It wakes the request's sender as the sender's own wake policy allows (a
//   passive copy otherwise, or when its inbox is full); past the hop limit it
//   wakes nobody. The send's transaction fences a revoked remote, a finished
//   entry, a removed sender and an agent whose owner is gone.

import { createHash } from "node:crypto";
import { ulid } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import type { OutEntry } from "@hitmeup/store/src/project/a2a-outbox.ts";
import { a2aImported, a2aOut } from "@hitmeup/store/src/project/a2a-outbox-state.ts";
import { type A2aRemote, a2aRemote } from "@hitmeup/store/src/project/a2a-remotes.ts";
import { wakeFrom } from "@hitmeup/store/src/project/agents.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import type { Recipient } from "@hitmeup/store/src/project/message-types.ts";
import {
  type NewAttachment,
  type NewMessage,
  sendMessageOnce,
} from "@hitmeup/store/src/project/messages.ts";
import { principal } from "@hitmeup/store/src/project/principals.ts";
import { store } from "../blob-io.ts";
import { notify } from "../hub.ts";
import { type AppState, now } from "../state.ts";
import { body, plan, shown, textOf } from "./outbound-plan.ts";
import { fetchFile, hold } from "./parts.ts";
import { sameOrigin } from "./remote-call.ts";

type Json = Record<string, unknown>;

/** What an import did: here now (or before), or fenced by the send's transaction. */
export type Imported = "done" | "fenced";

/** Store `bytes` as the remote's upload: the attachment `name` (`mime`). */
async function keep(
  st: AppState,
  db: ProjectDb,
  e: OutEntry,
  name: string,
  mime: string | null,
  bytes: Uint8Array,
) {
  const sha = createHash("sha256").update(bytes).digest("hex");
  await store(
    st,
    db,
    e.remote_id,
    sha,
    mime,
    new Blob([new Uint8Array(bytes)]).stream(),
    bytes.length,
  );
  return { name, sha256: sha, source: null } satisfies NewAttachment;
}

/** Whether entry `e` still waits for its remote (open, the remote live). */
function waiting(db: ProjectDb, e: OutEntry): boolean {
  const x = a2aOut(db, e.message_id);
  const open = x !== null && (x.state === "queued" || x.state === "accepted");
  return open && a2aRemote(db, e.remote_id)?.revoked_at === null;
}

/**
 * Whether the remote (`remoteName`; null: our own notice) may wake `sender`
 * under its wake policy: a person always; an agent or service with rules
 * only when one names the remote (`@name`). A notice is ours.
 */
function mayWake(db: ProjectDb, sender: string, remoteName: string | null): boolean {
  const p = principal(db, sender);
  if (p === null) return false;
  if (remoteName === null || p.kind === "human") return true;
  const rules = wakeFrom(db, sender);
  const want = remoteName.toLowerCase();
  return (
    rules.length === 0 || rules.some((r) => r.startsWith("@") && r.slice(1).toLowerCase() === want)
  );
}

/** Import remote message `msg` (`key`) as an answer to entry `e` of `remote` (null for our own notice, `kind` `event`). */
export async function importAnswer(
  st: AppState,
  db: ProjectDb,
  e: OutEntry,
  msg: Json,
  key: string,
  kind: string,
  remote: A2aRemote | null,
): Promise<Imported> {
  if (a2aImported(db, e.remote_id, key)) return "done";
  const p = plan(st.msgLimits, msg);
  const limit = st.msgLimits.attachmentBytes;
  const files = p.files.splice(0);
  const atts: NewAttachment[] = [];
  for (const f of files) {
    if ("raw" in f.src) {
      atts.push(await keep(st, db, e, f.name, f.mime, f.src.raw));
      continue;
    }
    // Within the server's room for buffers, held until the bytes are stored.
    const release = await hold(st);
    try {
      // Fenced once the remote is revoked or the entry done: checked after that wait, right before the request.
      if (remote !== null && !waiting(db, e)) return "fenced";
      const token = remote !== null && sameOrigin(f.src.url, remote.endpoint) ? remote.token : null;
      let got: [Uint8Array, string | null];
      try {
        got = await fetchFile(st.egress, f.src.url, limit, token);
      } catch (err) {
        p.notes.push(`[${shown(f.name)}: not fetched: ${(err as Error).message}]`);
        continue;
      }
      atts.push(await keep(st, db, e, f.name, f.mime ?? got[1], got[0]));
    } finally {
      release();
    }
  }
  const [text, whole] = body(st.msgLimits, textOf(p));
  if (whole !== null) {
    let name = "answer.md";
    for (let n = 2; atts.some((a) => a.name === name); n++) name = `answer-${n}.md`;
    atts.push(await keep(st, db, e, name, "text/markdown", new TextEncoder().encode(whole)));
  }
  const request = message(db, e.message_id);
  if (request === null) return "fenced";
  const t = now(st);
  const limits = st.msgLimits;
  const hops = request.hops + 1;
  const wake = hops <= limits.maxHops && mayWake(db, e.sender_id, remote?.name ?? null);
  const m: NewMessage = {
    id: ulid(),
    chat_kind: "dm",
    chat_id: e.thread_id,
    thread_id: request.thread_id,
    reply_to: request.id,
    sender_id: e.remote_id,
    kind,
    body: text,
    selectors: "{}",
    refs: null,
    hops,
    priority: "normal",
    deliver_by: null,
    created_at: t,
    session_id: null,
    attachments: atts,
    expires_at: null,
    collect_until: null,
    remote_targets: [],
    directory: null,
    authority: {
      kind: "a2a_import",
      import: {
        remote_id: e.remote_id,
        remote_message_id: key,
        request_id: request.id,
        notice: remote === null,
      },
    },
  };
  const caps = {
    fanout: limits.fanout,
    inbox_wake: limits.inboxWake,
    urgent_reserve: limits.inboxUrgentReserve,
    sender_rate: null,
  };
  const to = (w: boolean): Recipient => ({
    principal_id: e.sender_id,
    attention: w ? "wake" : "passive",
    reason: w ? "dm" : null,
  });
  const sendAs = (w: boolean) => sendMessageOnce(db, m, [], [to(w)], caps, null, () => "");
  try {
    try {
      sendAs(wake);
    } catch (err) {
      // A full inbox defers the wake, never the answer.
      if (!isKind(err, "inbox_full")) throw err;
      sendAs(false);
    }
  } catch (err) {
    if (isKind(err, "authority_lost")) return "fenced";
    throw err;
  }
  notify(st.hub, db.projectId);
  return "done";
}

/** Tell the request's sender `text` (our own notice), once. */
export const notice = (st: AppState, db: ProjectDb, e: OutEntry, text: string) =>
  importAnswer(st, db, e, { parts: [{ text }] }, `notice:${e.message_id}`, "event", null);
