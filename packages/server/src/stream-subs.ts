/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Subscriptions of a stream (hitmeup-server routes/stream.rs): the client
// sends `{"subscribe": [...]}` or `{"unsubscribe": [...]}` with `inbox`,
// `project:<p>` and `chat:<p>/<chat>`; the server answers each with
// `{"type": "subscribed", "subscriptions": [...]}`. The names in an ack
// (`project:<id>`, `chat:<id>/group:<id>`, `chat:<id>/dm:<id>`) are valid
// inputs too.

import { ApiError } from "@hitmeup/proto";
import { type Actor, resolveActor } from "./actor.ts";
import { invalid } from "./errors.ts";
import { canRead, dmChat, groupChat, resolveForRead } from "./messaging/chat.ts";
import { chatKey, type Subs } from "./messaging/stream-frames.ts";
import type { AppState } from "./state.ts";

/** The canonical names of `s`, as acked. */
export function subscriptionNames(s: Subs): string[] {
  const out = s.inbox ? ["inbox"] : [];
  for (const p of [...s.projects].sort()) out.push(`project:${p}`);
  for (const k of [...s.chats].sort()) {
    const [p, c] = k.split("\n");
    out.push(`chat:${p}/${c}`);
  }
  return out;
}

/** Apply a client control frame to `subs` (resolving names). */
export function applyControl(st: AppState, who: Actor, subs: Subs, frame: unknown): void {
  const f = (frame !== null && typeof frame === "object" ? frame : {}) as Record<string, unknown>;
  let add: boolean;
  let list: unknown;
  if ("subscribe" in f) [add, list] = [true, f.subscribe];
  else if ("unsubscribe" in f) [add, list] = [false, f.unsubscribe];
  else throw invalid('Send {"subscribe": [...]} or {"unsubscribe": [...]}.');
  if (!Array.isArray(list)) throw invalid("The list must be an array.");
  for (const item of list) {
    const s = typeof item === "string" ? item : "";
    if (s === "inbox") {
      subs.inbox = add;
    } else if (s.startsWith("project:")) {
      const p = s.slice("project:".length);
      // An acked name removes even after the membership ended.
      if (!add && subs.projects.delete(p)) continue;
      const ip = resolveActor(st, who, p);
      if (add) subs.projects.add(ip.project.id);
      else subs.projects.delete(ip.project.id);
    } else if (s.startsWith("chat:") && s.includes("/")) {
      const rest = s.slice("chat:".length);
      const at = rest.indexOf("/");
      const [p, chat] = [rest.slice(0, at), rest.slice(at + 1)];
      if (!add && subs.chats.delete(chatKey(p, chat))) continue;
      const ip = resolveActor(st, who, p);
      let c = null;
      if (chat.startsWith("group:")) c = groupChat(ip, chat.slice("group:".length));
      else if (chat.startsWith("dm:")) c = dmChat(ip, chat.slice("dm:".length));
      else c = resolveForRead(ip, chat);
      const key = chatKey(ip.project.id, `${c.kind}:${c.id}`);
      if (add) {
        // Same answer as for a chat that doesn't exist.
        if (!canRead(ip, c, null)) throw ApiError.addressNotFound(chat);
        subs.chats.add(key);
      } else subs.chats.delete(key);
    } else {
      throw invalid(`Unknown subscription ${JSON.stringify(s)}.`);
    }
  }
}
