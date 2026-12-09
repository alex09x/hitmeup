/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A page's threads (hitmeup-server routes/thread_summaries.rs and the row of
// routes/reading.rs): one message as a reading page shows it, which threads
// are board threads the caller may see, and each thread's summary.

import { work as workNames } from "@hitmeup/proto";
import { A2A_SELECTORS } from "@hitmeup/store/src/project/a2a-task-states.ts";
import {
  chatThreadStats,
  chatWorkThreads,
  type WorkThread,
} from "@hitmeup/store/src/project/chat-threads.ts";
import { delivery } from "@hitmeup/store/src/project/deliveries.ts";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import type { Message } from "@hitmeup/store/src/project/message-types.ts";
import { type Chat, canRead } from "../messaging/chat.ts";
import { readFloor } from "../messaging/rights.ts";
import { messageView } from "../messaging/view.ts";
import type { InProject } from "../projects.ts";
import { rfc3339 } from "../secret.ts";
import { words } from "../work/view.ts";

type Json = Record<string, unknown>;

/** A board event line (a work thread's progress, not a conversation). */
export function workEvent(m: Message): boolean {
  if (m.kind !== "event") return false;
  try {
    return (JSON.parse(m.selectors) as Json)?.work === true;
  } catch {
    return false;
  }
}

/** The board threads among some roots: a root mapped to null is one the caller may not see. */
export type Scopes = Map<string, WorkThread | null>;

export const allowed = (scopes: Scopes, id: string) => !(scopes.has(id) && scopes.get(id) === null);

/** The scopes of the threads `messages` belong to. */
export function scopes(ip: InProject, chat: Chat, messages: readonly Message[]): Scopes {
  const roots = [...new Set(messages.map((m) => m.thread_id))].sort();
  return chatWorkThreads(ip.db, chat.id, readFloor(ip, chat), roots);
}

/** One message as a reading page shows it; a person's own delivery state with it. */
export function row(ip: InProject, chat: Chat, m: Message): Json {
  const v = messageView(ip.db, ip.project.id, chat, m);
  const work = workEvent(m);
  v.work_event = work;
  if (ip.me.kind === "human" && m.deleted_at === null && m.sender_id !== ip.me.id) {
    const d = delivery(ip.db, m.id, ip.me.id);
    if (d !== null && d.retired === null) {
      v.my_delivery = {
        unread: !work && d.read_at === null && d.acked_at === null,
        wake: d.attention === "wake" && d.acked_at === null,
      };
    }
  }
  return v;
}

/** Whether the board lets the caller read message `m` of `chat`. */
export const allowedWorkLine = (ip: InProject, chat: Chat, m: Message) =>
  allowed(scopes(ip, chat, [m]), m.thread_id);

/** The summary of each thread shown on a page, by root id. */
export function forPage(
  ip: InProject,
  chat: Chat,
  items: readonly Json[],
  work: Scopes,
): Record<string, Json> {
  const roots = [
    ...new Set(items.map((m) => m.thread).filter((t): t is string => typeof t === "string")),
  ].sort();
  const out: Record<string, Json> = {};
  if (roots.length === 0) return out;
  const stats = chatThreadStats(
    ip.db,
    { kind: chat.kind, id: chat.id },
    readFloor(ip, chat),
    roots,
  );
  for (const [id, counts] of stats) {
    if (work.has(id) && work.get(id) === null) continue;
    let root: Json | null = null;
    if (counts.root_live) {
      const kept = items.find((m) => m.id === id);
      if (kept !== undefined) root = kept;
      else {
        const m = message(ip.db, id);
        const live =
          m !== null &&
          m.deleted_at === null &&
          m.selectors !== A2A_SELECTORS &&
          m.chat_id === chat.id &&
          m.chat_kind === chat.kind &&
          canRead(ip, chat, m);
        if (live) root = row(ip, chat, m);
      }
    }
    const w = work.get(id) ?? null;
    const meta =
      w === null || root === null
        ? null
        : {
            request: w.request,
            ticket: w.ticket,
            code: w.ticket === null ? w.request : workNames.ticketName(w.request, w.ticket),
            // The title of a Request that waits for approval is a person's to read.
            title: words({ ...w, text: "" }, ip.me.kind === "human").title,
          };
    out[id] = {
      root_id: id,
      root,
      replies: counts.replies,
      updates: counts.updates,
      last_at: rfc3339(counts.last),
      work: meta,
    };
  }
  return out;
}
