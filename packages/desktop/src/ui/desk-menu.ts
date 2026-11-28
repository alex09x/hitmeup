/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A message's menu on the desk (crates/hitmeup-desktop src/desk_menu.rs, the
// Interactions board): one open at a time; Reply in thread (desk-reply.ts);
// Pin or Unpin (one at a time: while one is on its way the menu says so; its
// outcome is said in its own chat, naming what it did); Who got it (the
// trace, its own generation); Results; Copy link. A stopped network side is
// said.

import { type Item, link } from "@hitmeup/desktop-core/src/message-menu.ts";
import type { MessageRow } from "@hitmeup/desktop-core/src/present.ts";
import type { ChatKey } from "@hitmeup/desktop-core/src/view.ts";
import type { Res } from "../protocol.ts";
import { type Desk, sameKey } from "./desk.ts";
import { STOPPED } from "./desk-attach.ts";
import { replyToMessage } from "./desk-reply.ts";
import { collectionOf, showResults } from "./desk-results.ts";

/** The trace shown from the menu. */
export type TraceView = {
  key: ChatKey;
  message: string;
  sender: string;
  asked: number;
  result?: Res<unknown>;
};

/** A pin or unpin on its way: its chat, and whether it pins. */
type PinAsked = { key: ChatKey; on: boolean; asked: number };

export class MenuState {
  /** The message whose menu is open. */
  open: [ChatKey, string] | undefined;
  pin: PinAsked | undefined;
  /** What became of the last action, in its chat. */
  note: [ChatKey, string] | undefined;
  trace: TraceView | undefined;
  /** Per chat: the message the next one answers (its id only). */
  replying = new Map<string, [ChatKey, string]>();
  /** Per chat: the reply selection's number, moved by every choice. */
  replyCtx = new Map<string, number>();
  replySeq = 0;
}

const inOpen = (d: Desk, key: ChatKey) => {
  const open = d.openKey();
  return open !== undefined && sameKey(open, key);
};

/** Open message `id`'s menu in the open chat, or close it. */
export function toggleMenu(d: Desk, id: string): void {
  const key = d.openKey();
  if (key === undefined) return;
  const o = d.menu.open;
  d.menu.open = o !== undefined && sameKey(o[0], key) && o[1] === id ? undefined : [key, id];
  d.notify();
}

/** The message whose menu is open in the open chat. */
export function menuOpen(d: Desk): string | undefined {
  const o = d.menu.open;
  return o !== undefined && inOpen(d, o[0]) ? o[1] : undefined;
}

const say = (d: Desk, key: ChatKey, note: string) => {
  d.menu.note = [key, note];
};

export function projectName(d: Desk, id: string): string {
  return d.projects.find(([p]) => p === id)?.[1] ?? id;
}

/** Do `item` on message `m` of the open chat (its menu closes). */
export function menuItem(d: Desk, item: Item, m: MessageRow): void {
  if (d.pane.pane !== "chat") return;
  const row = d.pane.row;
  if (item.item === "pin" && d.menu.pin !== undefined) {
    // Not dropped silently: the menu stays and says why.
    say(d, row.key, "A pin is on its way; try again when it is done.");
    d.notify();
    return;
  }
  d.menu.open = undefined;
  d.menu.note = undefined;
  if (item.item === "reply") replyToMessage(d, row.key, m.id);
  else if (item.item === "pin") {
    const g = d.generation();
    d.menu.pin = { key: row.key, on: item.on, asked: g };
    if (!d.ask({ c: "pin", project: row.key[0], message: m.id, on: item.on, generation: g })) {
      d.menu.pin = undefined;
      say(d, row.key, STOPPED);
    }
  } else if (item.item === "trace") {
    const g = d.generation();
    d.menu.trace = { key: row.key, message: m.id, sender: m.sender, asked: g };
    if (!d.ask({ c: "trace", project: row.key[0], message: m.id, generation: g }))
      d.menu.trace.result = { ok: false, why: STOPPED };
  } else if (item.item === "results") {
    const c = collectionOf(d, m.id);
    if (c !== undefined) showResults(d, row.key, c, m.id);
  } else {
    d.shell.copy(link(projectName(d, row.key[0]), row.reference, m.id));
    say(d, row.key, "Link copied.");
  }
  d.notify();
}

/** A pin or unpin was done (or why not): taken if it is the one on its way; said in its own chat. */
export function onPinned(d: Desk, generation: number, r: Res<null>): void {
  const p = d.menu.pin;
  if (p === undefined || p.asked !== generation) return;
  d.menu.pin = undefined;
  let note = `Not changed: ${r.ok ? "" : r.why}`;
  if (r.ok) note = p.on ? "Pinned." : "Unpinned.";
  say(d, p.key, note);
}

/** A trace came: the menu's own, if it is the one asked. */
export function onMenuTrace(d: Desk, message: string, generation: number, t: Res<unknown>): void {
  const v = d.menu.trace;
  if (v !== undefined && v.asked === generation && v.message === message) v.result = t;
}

export function menuTrace(d: Desk): TraceView | undefined {
  const t = d.menu.trace;
  return t !== undefined && inOpen(d, t.key) ? t : undefined;
}

export function closeTrace(d: Desk): void {
  d.menu.trace = undefined;
  d.notify();
}

/** What became of the last menu action, if it was in the open chat. */
export function menuNote(d: Desk): string | undefined {
  const n = d.menu.note;
  return n !== undefined && inOpen(d, n[0]) ? n[1] : undefined;
}
