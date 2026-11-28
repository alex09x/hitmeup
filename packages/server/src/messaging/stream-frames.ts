/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The frame of each kind of event for one subscriber (hitmeup-server
// messaging/stream.rs and stream_group.rs), rendered from the CURRENT state
// under the current access.

import { preview } from "@hitmeup/proto";
import { A2A_SELECTORS } from "@hitmeup/store/src/project/a2a-task-states.ts";
import { agentSession } from "@hitmeup/store/src/project/agent-sessions.ts";
import { type Delivery, delivery } from "@hitmeup/store/src/project/deliveries.ts";
import { replicaDirectory } from "@hitmeup/store/src/project/group-directory.ts";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import type { Message } from "@hitmeup/store/src/project/message-types.ts";
import { shownNameOf } from "@hitmeup/store/src/project/remote-names.ts";
import type { InProject } from "../projects.ts";
import { rfc3339 } from "../secret.ts";
import { type Chat, canRead, chatBy, chatOf } from "./chat.ts";
import { messageView } from "./view.ts";

type Json = Record<string, unknown>;

/** What a stream follows. */
export interface Subs {
  /** The subscriber's own deliveries in every project (`notice`, `delivery.updated`). */
  inbox: boolean;
  /** Whole projects (timeline of every chat the subscriber can read). */
  projects: Set<string>;
  /** Single chats, as `<project_id>\n<group:id|dm:id>`. */
  chats: Set<string>;
}

export const chatKey = (projectId: string, chat: string) => `${projectId}\n${chat}`;

export const newSubs = (): Subs => ({ inbox: false, projects: new Set(), chats: new Set() });

export const copySubs = (s: Subs): Subs => ({
  inbox: s.inbox,
  projects: new Set(s.projects),
  chats: new Set(s.chats),
});

/** A frame: its type, its data, and a notice carried with a timeline message. */
export type Frame = [type: string, data: unknown, notice: Json | null] | null;

const parse = (payload: string): Json => {
  try {
    const v: unknown = JSON.parse(payload);
    return v !== null && typeof v === "object" ? (v as Json) : {};
  } catch {
    return {};
  }
};

/** Whether `chat` is followed as a timeline: its project, or the chat itself. */
const followed = (ip: InProject, subs: Subs, chat: Chat) =>
  subs.projects.has(ip.project.id) ||
  subs.chats.has(chatKey(ip.project.id, `${chat.kind}:${chat.id}`));

/** Whether another live session of the caller (an agent) holds the delivery: then the notice goes only there. */
function leasedElsewhere(ip: InProject, d: Delivery, now: number): boolean {
  const holder = d.taken_by;
  if (
    holder === null ||
    ip.session_id === holder ||
    d.lease_expires_at === null ||
    d.lease_expires_at <= now
  ) {
    return false;
  }
  const s = agentSession(ip.db, holder);
  return s !== null && s.ended_at === null && s.token_expires_at > now;
}

/**
 * The wake notice of message `m` for the caller, if it is work for this
 * session now: a live wake delivery (not retired, not acked) of a message
 * that still exists, not leased to another live session.
 */
function notice(ip: InProject, subs: Subs, m: Message, chat: Chat, now: number): Json | null {
  const d = delivery(ip.db, m.id, ip.me.id);
  const live =
    d !== null &&
    subs.inbox &&
    m.deleted_at === null &&
    d.attention === "wake" &&
    d.retired === null &&
    d.state !== "acked" &&
    !leasedElsewhere(ip, d, now);
  if (!live) return null;
  // An A2A request's text is shown only where showing it hands it to the agent: never in a notice.
  const text = m.selectors === A2A_SELECTORS ? "" : (m.body ?? "");
  return {
    message_id: m.id,
    project_id: ip.project.id,
    reason: d.reason,
    chat: chat.name,
    from: m.sender_id,
    from_name: shownNameOf(ip.db, m.sender_id),
    preview: preview(text),
    // Where it stands among a client's inbox rows.
    seq: m.seq,
    created_at: rfc3339(m.created_at),
  };
}

/** The message a delivery or availability event names, readable by the caller, with its chat. */
function readable(ip: InProject, data: Json): [Message, Chat] | null {
  const m = message(ip.db, typeof data.message_id === "string" ? data.message_id : "");
  if (m === null) return null;
  const chat = chatOf(ip, m);
  return canRead(ip, chat, m) ? [m, chat] : null;
}

/** A lapsed lease gave a delivery back: notify the agent's sessions again. */
export function availableFrame(ip: InProject, subs: Subs, payload: string, now: number): Frame {
  const data = parse(payload);
  if (!subs.inbox || data.recipient !== ip.me.id) return null;
  const found = readable(ip, data);
  if (found === null) return null;
  const n = notice(ip, subs, found[0], found[1], now);
  return n === null ? null : ["notice", n, null];
}

/** A new message: in a followed timeline (with a notice when it is work), or a notice alone. */
export function messageFrame(ip: InProject, subs: Subs, id: string, now: number): Frame {
  const m = message(ip.db, id);
  if (m === null) return null;
  const chat = chatOf(ip, m);
  if (!canRead(ip, chat, m)) return null;
  const n = notice(ip, subs, m, chat, now);
  if (followed(ip, subs, chat))
    return ["message.created", messageView(ip.db, ip.project.id, chat, m), n];
  return n === null ? null : ["notice", n, null];
}

/**
 * A change to a message in a followed timeline, or to one that came to an
 * inbox subscriber as work, from the message's CURRENT state: an edit
 * carries the current message, a deletion only its tombstone, a pin its new
 * state, a files update the message as it is now.
 */
export function changeFrame(
  ip: InProject,
  subs: Subs,
  kind: string,
  id: string,
  payload: string,
): Frame {
  const m = message(ip.db, id);
  if (m === null) return null;
  const chat = chatOf(ip, m);
  const work = subs.inbox && delivery(ip.db, m.id, ip.me.id)?.attention === "wake";
  if (!(followed(ip, subs, chat) || work) || !canRead(ip, chat, m)) return null;
  const live = m.deleted_at === null;
  if ((kind === "message.edited" || kind === "message.updated") && live) {
    return [kind, messageView(ip.db, ip.project.id, chat, m), null];
  }
  if (kind === "message.deleted") {
    const deleted = { by: m.deleted_by, at: m.deleted_at === null ? null : rfc3339(m.deleted_at) };
    return ["message.deleted", { message_id: m.id, chat: chat.id, deleted }, null];
  }
  if (kind === "message.pinned" && live) {
    const data = parse(payload);
    return [
      "message.pinned",
      { message_id: m.id, chat: chat.id, pinned: data.pinned ?? null, by: data.by ?? null },
      null,
    ];
  }
  return null;
}

/** A delivery's state changed: for its recipient, while the message is still readable. */
export function deliveryFrame(ip: InProject, subs: Subs, payload: string): Frame {
  const data = parse(payload);
  if (!subs.inbox || data.recipient !== ip.me.id) return null;
  return readable(ip, data) === null ? null : ["delivery.updated", data, null];
}

/**
 * `group.directory` when a replica applied its owner's new directory, for
 * subscribers who follow the project or that group and may read it. A
 * timeline update, never a wake.
 */
export function directoryFrame(ip: InProject, subs: Subs, gid: string): Frame {
  if (!(subs.projects.has(ip.project.id) || subs.chats.has(chatKey(ip.project.id, `group:${gid}`))))
    return null;
  // The one read boundary, as for its messages.
  if (!canRead(ip, chatBy(ip, "group", gid), null)) return null;
  const d = replicaDirectory(ip.db, gid);
  let directory: unknown = [];
  if (d !== null) {
    try {
      directory = JSON.parse(d);
    } catch {}
  }
  return ["group.directory", { group_id: gid, directory }, null];
}
