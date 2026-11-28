/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// At the keeper of a chat: a linked project's member's post into it
// (hitmeup-server fed/accept_post.rs), shared by proposals into a shared
// group (routes/fed-propose.ts) and submissions into a DM kept here.
//
// The content obeys the same rules as a local send (the shared body limits,
// kind, priority, the hop limit computed here); a breach is a permanent
// refusal, signed like an acceptance, so the sender stops retrying. The op
// id is the idempotency key per link instance, over the TARGET chat and
// what the post says: an accepted retry gets the same message, the same op
// id for another chat or content is refused. What allows the post is checked
// before the work and again inside the send's transaction.

import { canonicalJson, checkBody, type Limits, ulid } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import type { OpRecord } from "@hitmeup/store/src/ops.ts";
import type { Authority } from "@hitmeup/store/src/project/fed-authority.ts";
import { authorityLost } from "@hitmeup/store/src/project/fed-authority.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { replayed } from "@hitmeup/store/src/project/membership.ts";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import { type NewMessage, sendMessageOnce } from "@hitmeup/store/src/project/messages.ts";
import { principal } from "@hitmeup/store/src/project/principals.ts";
import type { Project } from "@hitmeup/store/src/server/projects.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { dmChat, groupChat } from "../messaging/chat.ts";
import { fanOut, type LinkedDmWake, nextHops } from "../messaging/wake.ts";
import type { InProject } from "../projects.ts";
import { hash } from "../secret.ts";
import type { AppState } from "../state.ts";
import { canonicalId } from "./keys.ts";

/** How long an op id answers a retry with its message; the sender stops retrying well before. */
export const OP_TTL_MS = 30 * 86_400_000;

/** A post as requested. */
export interface Post {
  op_id: string;
  /** The member's id in its own project. */
  sender: string;
  kind: string;
  body: string;
  priority: string;
  reply_to: string | null;
}

/** Where a post goes and what allows it. */
export interface Target {
  chat_kind: "group" | "dm";
  /** The group or DM thread here. */
  chat_id: string;
  /** The link instance it came over (the idempotency scope). */
  link_id: string;
  /** The local principal of the posting member. */
  member: string;
  authority: Authority;
  linked_dm: LinkedDmWake | null;
}

/** A post's outcome: its message id, or why it is refused for good. */
export type Outcome = { ok: string } | { refused: string };

/** The request's op id and sender (malformed: a bad request, unsigned). */
export function ids(v: Record<string, unknown>): [string, string] {
  const op = v.op_id;
  const sender = v.sender;
  if (
    typeof op === "string" &&
    canonicalId(op) &&
    typeof sender === "string" &&
    canonicalId(sender)
  ) {
    return [op, sender];
  }
  throw invalid("`op_id` and `sender` are canonical ids.");
}

/** The post `v` carries, by the rules of a local send; a string is why it is refused for good. */
export function parse(
  v: Record<string, unknown>,
  [opId, sender]: [string, string],
  limits: Limits,
): Post | string {
  const kind = typeof v.kind === "string" ? v.kind : "text";
  const priority = typeof v.priority === "string" ? v.priority : "normal";
  if (!(kind === "text" || kind === "event") || !(priority === "normal" || priority === "low")) {
    return "`kind` is text|event; `priority` is normal|low";
  }
  if (typeof v.body !== "string") return "`body` is a text";
  const body = v.body;
  try {
    checkBody(body, limits);
  } catch (e) {
    return (e as Error).message;
  }
  if (body.trim() === "") return "`body` is empty";
  let replyTo: string | null = null;
  if (v.reply_to !== null && v.reply_to !== undefined) {
    if (typeof v.reply_to !== "string" || !canonicalId(v.reply_to))
      return "`reply_to` is a message id";
    replyTo = v.reply_to;
  }
  return { op_id: opId, sender, kind, body, priority, reply_to: replyTo };
}

/** The message id a stored answer names. */
function stored(response: string): string {
  try {
    const v = JSON.parse(response) as { message_id?: unknown };
    if (typeof v.message_id === "string") return v.message_id;
  } catch {}
  throw invalid("The stored answer for this op id is unreadable.");
}

const storeMessage = (e: unknown) =>
  (e as { detail?: { message?: string } }).detail?.message ?? String(e);

/**
 * Post `p` into `t` as its member: its message id, or why it is refused for
 * good; a passing condition (a full inbox, a rate limit, a directory change)
 * throws: the sender tries again.
 */
export function acceptPost(
  st: AppState,
  project: Project,
  db: ProjectDb,
  t: Target,
  p: Post,
  now: number,
): Outcome {
  const refused = (why: string): Outcome => ({ refused: why });
  const endpoint = `fed ${t.chat_kind} post ${t.link_id}`;
  const digest = hash(
    canonicalJson({
      chat: `${t.chat_kind}:${t.chat_id}`,
      sender: p.sender,
      kind: p.kind,
      body: p.body,
      priority: p.priority,
      reply_to: p.reply_to,
    }),
  );
  const op = (response: string): OpRecord => ({
    principal: t.member,
    endpoint,
    key: p.op_id,
    digest,
    status: 201,
    response,
    expires_at: now + OP_TTL_MS,
  });
  // Accepted before (its answer lost): the same message, whatever holds now.
  try {
    const before = replayed(db, op(""), now);
    if (before !== null) return { ok: stored(before.response) };
  } catch (e) {
    if (isKind(e, "idempotency_key_reused")) return refused("this op id was used for another post");
    throw e;
  }
  const lost = authorityLost(db, t.authority, {
    chat_kind: t.chat_kind,
    chat_id: t.chat_id,
    sender_id: t.member,
  });
  if (lost !== null) return refused(lost);
  const me = principal(db, t.member);
  if (me === null || me.removed_at !== null) return refused("the sender is not a member here");
  const ip: InProject = { project, db, me, session_id: null, scope: null };
  const chat = t.chat_kind === "group" ? groupChat(ip, t.chat_id) : dmChat(ip, t.chat_id);
  let parent: ReturnType<typeof message> = null;
  if (p.reply_to !== null) {
    const m = message(db, p.reply_to);
    if (
      m === null ||
      m.chat_kind !== t.chat_kind ||
      m.chat_id !== t.chat_id ||
      m.deleted_at !== null
    ) {
      return refused("the message it replies to is not in this chat");
    }
    parent = m;
  }
  const limits = st.msgLimits;
  const hops = nextHops(me.kind, parent?.hops ?? null);
  if (hops > limits.maxHops)
    return refused(`the reply chain would pass the hop limit (${limits.maxHops})`);
  const fan = fanOut(ip, chat, p.body, {
    notify: null,
    all: false,
    reply_to_sender: parent?.sender_id ?? null,
    linked_dm: t.linked_dm,
  });
  const id = ulid();
  const selectors = t.chat_kind === "group" ? { chat: `#${chat.name}` } : { chat: t.chat_id };
  const msg: NewMessage = {
    id,
    thread_id: parent?.thread_id ?? id,
    chat_kind: t.chat_kind,
    chat_id: t.chat_id,
    reply_to: p.reply_to,
    sender_id: me.id,
    kind: p.kind,
    body: p.body,
    selectors: canonicalJson(selectors),
    refs: null,
    hops,
    priority: p.priority,
    deliver_by: null,
    created_at: now,
    session_id: null,
    attachments: [],
    expires_at: null,
    collect_until: null,
    remote_targets: fan.remote,
    directory: fan.directory,
    authority: t.authority,
  };
  const reply = canonicalJson({ message_id: id });
  try {
    const res = sendMessageOnce(
      db,
      msg,
      fan.mentions,
      fan.recipients,
      {
        fanout: limits.fanout,
        inbox_wake: limits.inboxWake,
        urgent_reserve: limits.inboxUrgentReserve,
        sender_rate: limits.agentMessagesPer10m,
      },
      op(reply),
      () => reply,
    );
    if ("replayed" in res) return { ok: stored(res.replayed.response) };
  } catch (e) {
    if (isKind(e, "idempotency_key_reused")) return refused("this op id was used for another post");
    if (isKind(e, "authority_lost")) return refused(storeMessage(e));
    throw e;
  }
  notify(st.hub, db.projectId);
  return { ok: id };
}
