/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board, shared by its routes (hitmeup-server work/mod.rs): who the
// caller is on the board, which items it may see, and the line a change
// writes into the item's thread.
// - An item lives in a group: who reads the group sees the item, who may
//   post in it may ask for a change. What the change may be is the table in
//   `@hitmeup/proto` work.
// - Every change writes one line in the item's thread, in the same
//   transaction (the store). The line wakes nobody and is made by the
//   server: no text of a person or an agent is read as a mention there.

import { ApiError, canonicalJson, type Limits, work as proto, ulid } from "@hitmeup/proto";
import type { Recipient } from "@hitmeup/store/src/project/message-types.ts";
import {
  type By,
  type Post,
  type Request,
  type Ticket,
  workBlockers,
  workRequest,
  workTicket,
  workTicketById,
  workTickets,
} from "@hitmeup/store/src/project/work.ts";
import type { Blocker } from "@hitmeup/store/src/project/work-sender.ts";
import { invalid } from "../errors.ts";
import { type Chat, canRead, chatBy, groupChat } from "../messaging/chat.ts";
import { checkPost, readFloor } from "../messaging/rights.ts";
import type { Frame, Subs } from "../messaging/stream-frames.ts";
import { chatKey } from "../messaging/stream-frames.ts";
import { fanOut } from "../messaging/wake.ts";
import type { InProject } from "../projects.ts";

/** A note on a move or a return: as long as a Ticket's own text may be. */
export {
  CRITERIA_MAX,
  CRITERION_MAX,
  SPEC_MAX,
  TEXT_MAX,
  TEXT_MAX as NOTE_MAX,
  TITLE_MAX,
} from "@hitmeup/proto";

/** Who the caller is on the board. */
export function mover(ip: InProject): proto.Mover {
  if (ip.me.kind === "human") return "person";
  if (ip.me.kind === "agent" && ip.me.roles.includes("coordinator")) return "coordinator";
  return "agent";
}

/** Whether the caller is a person (not an agent): who may read what waits for approval. */
export const person = (ip: InProject): boolean => ip.me.kind === "human";

/** A refusal of the table, as the API says it. */
export const refused = (why: string) =>
  new ApiError("work.move_refused", why).withHint(
    "See what can be done with `hmu request show` or `hmu ticket show`.",
  );

/** A refusal by a rule said here. */
export const rule = (why: string) => new ApiError("work.move_refused", why);

const missing = (what: string) => ApiError.addressNotFound(what);

/** Whether an item made at `seq` is there for a caller whose history in its group starts after `floor`. */
export const after = (floor: number, seq: number) => floor === 0 || seq > floor;

/** Whether a Ticket another one waits for is named to the caller: one of the same group whose Request it sees. */
export const named = (floor: number, chat: string, b: Blocker) =>
  b.chat_id === chat && after(floor, b.request_seq);

/** A group chat for a board read, or null when it is gone; any other failure is a failure. */
function boardChat(ip: InProject, id: string): Chat | null {
  try {
    return chatBy(ip, "group", id);
  } catch (e) {
    if (e instanceof ApiError && e.code === "address.not_found") return null;
    throw e;
  }
}

/**
 * Request `r` with its group as the caller sees it, or null when the caller
 * may not read that group (or it is gone). The group comes without its
 * audience: only the caller's own seat is read.
 */
export function seen(ip: InProject, r: Request): [Request, Chat] | null {
  const chat = boardChat(ip, r.chat_id);
  if (chat === null || !canRead(ip, chat, null)) return null;
  return after(readFloor(ip, chat), r.created_seq) ? [r, chat] : null;
}

/** The Request `key` names (its code or its id) and its group, for a caller who may read it; else not found. */
export function request(ip: InProject, key: string): [Request, Chat] {
  const r = workRequest(ip.db, key);
  const found = r === null ? null : seen(ip, r);
  if (found === null) throw missing(`request ${key}`);
  return found;
}

/** The Tickets of Request `r` (in group `chat`) that are there for the caller, in their order. */
export function tickets(ip: InProject, r: Request, chat: Chat): Ticket[] {
  const floor = readFloor(ip, chat);
  return workTickets(ip.db, r.id).filter((t) => after(floor, t.created_seq));
}

/** Ticket `n` of the Request `key` names, with that Request and its group. */
export function ticket(ip: InProject, key: string, n: number): [Ticket, Request, Chat] {
  const [r, chat] = request(ip, key);
  const t = workTicket(ip.db, r.id, n);
  if (t === null || !after(readFloor(ip, chat), t.created_seq))
    throw missing(`ticket ${r.code}#${n}`);
  return [t, r, chat];
}

/** Who asks for a change, for the store: with the role the caller's right rests on, checked again in the write. */
export const by = (ip: InProject, now: number): By => ({
  actor: ip.me.id,
  role: mover(ip) === "coordinator" ? "coordinator" : null,
  now,
});

/** The frame that tells a stream a board item changed, for a subscriber that follows its group and may read it now. */
export function frame(ip: InProject, subs: Subs, payload: string): Frame {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(payload) as Record<string, unknown>;
  } catch {
    return null;
  }
  const { id, chat_id: chatId } = data;
  if (typeof id !== "string" || typeof chatId !== "string") return null;
  if (
    !(subs.projects.has(ip.project.id) || subs.chats.has(chatKey(ip.project.id, `group:${chatId}`)))
  )
    return null;
  // The name as it is now; the state and revision the event was for. A Ticket is seen with its Request.
  let item: [string, number] | null = null;
  if (data.kind === "ticket") {
    const t = workTicketById(ip.db, id);
    if (t !== null) item = [proto.ticketName(t.code, t.n), t.request_seq];
  } else {
    const r = workRequest(ip.db, id);
    if (r !== null) item = [r.code, r.created_seq];
  }
  if (item === null) return null;
  const chat = boardChat(ip, chatId);
  if (chat === null || !canRead(ip, chat, null) || !after(readFloor(ip, chat), item[1]))
    return null;
  return ["work.updated", { ...data, name: item[0] }, null];
}

/** `s` cut to `max` characters, with `…` when something was cut. */
export function cut(s: string, max: number): string {
  const chars = [...s];
  if (chars.length <= max) return s;
  return `${chars
    .slice(0, Math.max(0, max - 1))
    .join("")
    .trimEnd()}…`;
}

/** A text of at most `max` characters, trimmed; an empty one is refused unless `mayBeEmpty`. */
export function bounded(s: string, max: number, what: string, mayBeEmpty: boolean): string {
  const t = s.trim();
  if (t === "" && !mayBeEmpty) throw invalid(`\`${what}\` is empty.`);
  if ([...t].length > max) throw invalid(`\`${what}\` is longer than ${max} characters.`);
  return t;
}

const quiet = (r: Recipient): Recipient => ({
  principal_id: r.principal_id,
  attention: "passive",
  reason: "work",
});

/**
 * The line `body` of the caller in `chat`: the first of a new thread (no
 * `thread`), or one more in `thread`. It wakes nobody. Throws when the
 * caller may not post there.
 */
export function line(
  ip: InProject,
  given: Chat,
  thread: string | null,
  body: string,
  limits: Limits,
  now: number,
): Post {
  // The group with its audience as it is now.
  const chat = groupChat(ip, given.builtin ? "#all" : given.id);
  checkPost(ip, chat);
  return serverLine(ip, chat, thread, body, limits, now);
}

/**
 * The line `body` in `chat` (with its audience) that the server writes on its
 * own account of a change the caller was allowed to make: no posting right of
 * the caller is asked. It wakes nobody.
 */
export function serverLine(
  ip: InProject,
  chat: Chat,
  thread: string | null,
  body: string,
  limits: Limits,
  now: number,
): Post {
  // No text is read for mentions: the line is the server's.
  const fan = fanOut(ip, chat, "", {
    notify: null,
    all: false,
    reply_to_sender: null,
    linked_dm: null,
  });
  const id = ulid();
  return {
    msg: {
      id,
      thread_id: thread ?? id,
      reply_to: thread,
      chat_kind: chat.kind,
      chat_id: chat.id,
      sender_id: ip.me.id,
      kind: "event",
      body: cut(body, limits.bodyChars),
      selectors: canonicalJson({ chat: `#${chat.name}`, work: true }),
      refs: null,
      hops: 0,
      priority: "normal",
      deliver_by: null,
      created_at: now,
      // Not a reply of a session to a delivery: it takes no lease.
      session_id: null,
      attachments: [],
      expires_at: null,
      collect_until: null,
      remote_targets: fan.remote.map(quiet),
      directory: fan.directory,
      authority: null,
    },
    recipients: fan.recipients.map(quiet),
    limits: {
      fanout: limits.fanout,
      inbox_wake: limits.inboxWake,
      urgent_reserve: limits.inboxUrgentReserve,
      // People are not rate limited; agents and services are.
      sender_rate: ip.me.kind !== "human" ? limits.agentMessagesPer10m : null,
    },
  };
}

/**
 * The refusal for Ticket `t` (in group `chat`) that cannot be Ready yet: it
 * names the Tickets it waits for that are there for the caller, and counts
 * the others.
 */
export function blocked(ip: InProject, t: Ticket, chat: Chat): ApiError {
  const floor = readFloor(ip, chat);
  const open = workBlockers(ip.db, t.id).filter((b) => b.state !== "done");
  const names = open.filter((b) => named(floor, t.chat_id, b)).map((b) => b.name);
  const hidden = open.length - names.length;
  let what: string;
  if (names.length === 0)
    what =
      hidden === 1
        ? "a Ticket that is not shown to you"
        : `${hidden} Tickets that are not shown to you`;
  else if (hidden === 0) what = names.join(", ");
  else what = `${names.join(", ")} and ${hidden} more not shown to you`;
  return new ApiError("work.blocked", `This Ticket waits for ${what}.`).withHint(
    "It can be Ready when they are Done. To change what it waits for, edit it while it is in Backlog.",
  );
}

/** One more line of the same change: as `base` (its sender, its group, who gets it), in `thread`, saying `body`. */
export function also(base: Post, thread: string, body: string, limits: Limits): Post {
  let chat: unknown = null;
  try {
    chat = (JSON.parse(base.msg.selectors) as Record<string, unknown>).chat ?? null;
  } catch {}
  return {
    recipients: base.recipients,
    msg: {
      ...base.msg,
      id: ulid(),
      thread_id: thread,
      reply_to: thread,
      body: cut(body, limits.bodyChars),
      // Marked so that it is not counted against what the sender posts next either.
      selectors: canonicalJson({ chat, work: true, more: true }),
    },
    // One action, one count against the sender's rate: the first line's.
    limits: { ...base.limits, sender_rate: null },
  };
}

/** Whether the caller may write a spec and Tickets: a person, or the coordinator. */
export function shapes(ip: InProject): void {
  const m = mover(ip);
  if (m === "person" || m === "coordinator") return;
  throw ApiError.scopeForbidden().withHint(
    "A spec and Tickets are written by a person or by an agent with the `coordinator` role.",
  );
}
