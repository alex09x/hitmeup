/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Changing sent messages (hitmeup-server routes/changes.rs): `PATCH` and
// `DELETE …/messages/{id}`, `PUT` and `DELETE …/messages/{id}/pin`,
// `GET …/chats/{chat}/pins` and `GET …/messages/{id}/trace`.
// - Edit: the sender only, while the message exists.
// - Delete: the sender, an admin of the group, or a project admin (an agent
//   moderates only while its owner may).
// - Pin: a DM participant; in a group per its `pins` setting.
// - Trace: the sender, the sending agent's owner, and auditors, within the
//   credential's scope.

import { ApiError, canonicalJson, checkBody } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { agentOwner } from "@hitmeup/store/src/project/agents.ts";
import {
  pins as chatPins,
  deleteMessage,
  editMessage,
  setPinned,
  trace as traceRows,
} from "@hitmeup/store/src/project/edits.ts";
import { group } from "@hitmeup/store/src/project/groups.ts";
import { replayed } from "@hitmeup/store/src/project/membership.ts";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import type { Message } from "@hitmeup/store/src/project/message-types.ts";
import { shownNameOf } from "@hitmeup/store/src/project/remote-names.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { idemKey, opRecord, reply } from "../idem.ts";
import { type Chat, canRead, chatOf, readableMessage, resolveForRead } from "../messaging/chat.ts";
import { changedHere } from "../messaging/propose.ts";
import { checkPost, moderates, scopeAllows } from "../messaging/rights.ts";
import { checkStyle } from "../messaging/style.ts";
import { messageView, settledReply } from "../messaging/view.ts";
import type { InProject } from "../projects.ts";
import { rfc3339 } from "../secret.ts";
import { type AppState, now as stNow } from "../state.ts";
import { inProjectAs } from "./reading.ts";
import { allowedWorkLine } from "./thread-summaries.ts";

const deleted = () =>
  new ApiError("message.deleted", "The message was deleted.").withHint(
    "Nothing to change any more.",
  );

const forbid = (hint: string) => ApiError.scopeForbidden().withHint(hint);

/** A change is a write: the credential must allow posting in the chat, whatever the caller's identity would allow. */
function checkCeiling(ip: InProject, chat: Chat): void {
  if (!scopeAllows(ip.scope, "post", chat)) {
    throw forbid("This token's scope is read-only here; changes need a post grant.");
  }
}

/** A store `not_found` on a change: the message is gone. */
function storeErr<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (isKind(e, "not_found")) throw deleted();
    throw e;
  }
}

const EditReq = z.object({
  body: z.string(),
  /** The text's language (a tag like `en`), for the style rule. */
  lang: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
});

/** Edit the body (sender only): a new revision; nobody is woken again. A keyed replay returns the first reply. */
export async function edit(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, EditReq);
  const idem = idemKey(c.req.raw.headers, req);
  checkBody(req.body, st.msgLimits);
  if (req.body.trim() === "") throw invalid("`body` is empty.");
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const [m, chat] = readableMessage(ip, c.req.param("id") ?? "");
  if (m.sender_id !== ip.me.id) throw forbid("Only the sender edits a message; reply instead.");
  checkCeiling(ip, chat);
  changedHere(ip, chat, true);
  // A keyed retry of an edit that succeeded is its stored reply, even if a rule changed since.
  const endpoint = `PATCH /v1/projects/${ip.project.id}/messages/${m.id}`;
  const before =
    idem === null ? null : replayed(ip.db, opRecord(idem, ip.me.id, endpoint, 200, "", now), now);
  if (before !== null) return reply(before.status, settledReply(ip.db, before.response));
  // A digest is the server's record of a collection, not its asker's words: nobody edits it.
  if (m.kind === "digest") throw forbid("A digest is written by the server and can't be edited.");
  // The same style rule as a send (strict mode refuses; warnings are for sends).
  checkStyle(ip, req.body, req.lang);
  // The reply is planned from the write, so it can be kept with the key.
  const planned: Message = { ...m, body: req.body, edited_at: now };
  const body = canonicalJson(messageView(ip.db, ip.project.id, chat, planned));
  const op = idem === null ? null : opRecord(idem, ip.me.id, endpoint, 200, body, now);
  const res = storeErr(() => editMessage(ip.db, m.id, req.body, now, op));
  if ("replayed" in res)
    return reply(res.replayed.status, settledReply(ip.db, res.replayed.response));
  notify(st.hub, ip.project.id);
  return reply(200, body);
}

/**
 * The message to delete and its chat. Deleting needs no read access: the
 * sender and the chat's admins may, from the message's metadata alone.
 * Anyone else gets `address.not_found`, unless they can read it.
 */
function deletable(ip: InProject, id: string): [Message, Chat] {
  const missing = () => ApiError.addressNotFound(`message ${id}`);
  const m = message(ip.db, id);
  if (m === null) throw missing();
  const chat = chatOf(ip, m);
  if (m.sender_id === ip.me.id || moderates(ip, chat)) return [m, chat];
  if (canRead(ip, chat, m))
    throw forbid("Only the sender, a group admin or a project admin deletes a message.");
  throw missing();
}

/** Delete (sender, group admin, project admin): a tombstone. A keyed retry of a successful delete is its 204 again. */
export function remove(c: Context, st: AppState): Response {
  const id = c.req.param("id") ?? "";
  const idem = idemKey(c.req.raw.headers, { delete: id });
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const [m, chat] = deletable(ip, id);
  checkCeiling(ip, chat);
  changedHere(ip, chat, false);
  const endpoint = `DELETE /v1/projects/${ip.project.id}/messages/${m.id}`;
  const op = idem === null ? null : opRecord(idem, ip.me.id, endpoint, 204, "null", now);
  const tombstone = canonicalJson({ by: ip.me.id, at: rfc3339(now) });
  const res = storeErr(() => deleteMessage(ip.db, m.id, ip.me.id, now, op, tombstone));
  if ("replayed" in res) {
    const s = res.replayed.status;
    return new Response(null, { status: Number.isInteger(s) && s >= 200 && s <= 599 ? s : 204 });
  }
  notify(st.hub, ip.project.id);
  return new Response(null, { status: 204 });
}

/** Whether the caller may pin in `chat`. */
export function mayPin(ip: InProject, chat: Chat): boolean {
  if (chat.kind === "dm") return chat.my_role !== null;
  const setting = chat.builtin ? "admins" : (group(ip.db, chat.id)?.pins ?? "admins");
  if (setting !== "members") return moderates(ip, chat);
  try {
    checkPost(ip, chat);
  } catch (e) {
    // A refusal means no; a storage failure is an error.
    if (e instanceof ApiError && e.code.startsWith("scope.")) return false;
    throw e;
  }
  return chat.my_role !== "sponsor";
}

function pinAs(c: Context, st: AppState, pinned: boolean): Response {
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const [m, chat] = readableMessage(ip, c.req.param("id") ?? "");
  if (m.deleted_at !== null) throw deleted();
  if (!mayPin(ip, chat)) {
    throw forbid(
      "Pins in this chat are for its admins (or for those who may post, per the group setting).",
    );
  }
  checkCeiling(ip, chat);
  if (storeErr(() => setPinned(ip.db, m.id, pinned, ip.me.id, now))) notify(st.hub, ip.project.id);
  return c.json({ message_id: m.id, pinned });
}

/** `PUT …/messages/{id}/pin`. */
export const pin = (c: Context, st: AppState) => pinAs(c, st, true);

/** `DELETE …/messages/{id}/pin`. */
export const unpin = (c: Context, st: AppState) => pinAs(c, st, false);

/** `GET …/chats/{chat}/pins`: pinned messages the caller may read. */
export function pins(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  const key = c.req.param("chat") ?? "";
  const chat = resolveForRead(ip, key);
  if (!canRead(ip, chat, null)) throw ApiError.addressNotFound(key);
  const items = chatPins(ip.db, chat.kind, chat.id).flatMap((p) => {
    // A pinned message gone by its ttl is no pin any more.
    const m = message(ip.db, p.message_id);
    if (m === null || m.deleted_at !== null) return [];
    if (!canRead(ip, chat, m) || !allowedWorkLine(ip, chat, m)) return [];
    return [
      {
        message: messageView(ip.db, ip.project.id, chat, m),
        pinned_by: { id: p.pinned_by, name: shownNameOf(ip.db, p.pinned_by) },
        pinned_at: rfc3339(p.pinned_at),
      },
    ];
  });
  return c.json({ items });
}

/** `GET …/messages/{id}/trace`: per-recipient attention and delivery. */
export function trace(c: Context, st: AppState): Response {
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const id = c.req.param("id") ?? "";
  // The trace (who got it and how; no text) is the sender's, its owner's and
  // auditors': granted from the metadata alone. Others can't tell it from a
  // missing message unless they can read it.
  const missing = () => ApiError.addressNotFound(`message ${id}`);
  const m = message(ip.db, id);
  if (m === null) throw missing();
  const owner = agentOwner(ip.db, m.sender_id);
  const ownerOfSender = owner !== null && ip.me.account_id === owner.owner_account_id;
  const chat = chatOf(ip, m);
  if (m.sender_id !== ip.me.id && !ownerOfSender && !ip.me.audit) {
    if (canRead(ip, chat, m))
      throw forbid("A trace is for the sender, the sending agent's owner and auditors.");
    throw missing();
  }
  // The credential bounds it too: a read grant for the chat, or a post grant there for its own message.
  const receipt = m.sender_id === ip.me.id && scopeAllows(ip.scope, "post", chat);
  if (!scopeAllows(ip.scope, "read", chat) && !receipt) throw missing();
  const items = traceRows(ip.db, m.id, now).map((r) => ({
    recipient: { id: r.recipient_id, name: shownNameOf(ip.db, r.recipient_id) },
    attention: r.attention,
    reason: r.reason,
    state: r.state,
    read_at: r.read_at === null ? null : rfc3339(r.read_at),
    acked_at: r.acked_at === null ? null : rfc3339(r.acked_at),
    retired: r.retired,
    // Which session works on it: the live lease, and the session that took it last.
    lease: r.lease === null ? null : { session: r.lease.session, until: rfc3339(r.lease.until) },
    handled_by: r.handled_by,
  }));
  return c.json({ message_id: m.id, items });
}
