/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Reply in thread (crates/hitmeup-desktop src/desk_reply.rs): per chat, the
// id of the message the next one answers, and the selection's number (moved
// by every choice). What it says is read from the chat as checked now. A
// draft is its text's revision AND its selection's number: a receipt clears
// the text and the reply only if both are still the ones it was submitted
// with. A project or chat no longer readable takes its reply along.

import { replyLine } from "@hitmeup/desktop-core/src/message-menu.ts";
import type { ChatKey } from "@hitmeup/desktop-core/src/view.ts";
import { type Desk, k } from "./desk.ts";

/** The reply selection of chat `key` changed (or its draft beyond its text): a new number. */
export function draftMoved(d: Desk, key: ChatKey): void {
  d.menu.replySeq += 1;
  d.menu.replyCtx.set(k(key), d.menu.replySeq);
}

/** The reply selection's number of chat `key` (part of its draft). */
export const replyCtx = (d: Desk, key: ChatKey) => d.menu.replyCtx.get(k(key)) ?? 0;

/** The next message in chat `key` answers message `id`. */
export function replyToMessage(d: Desk, key: ChatKey, id: string): void {
  d.menu.replying.set(k(key), [key, id]);
  draftMoved(d, key);
}

/** The message chat `key`'s next message answers. */
export const replyTo = (d: Desk, key: ChatKey) => d.menu.replying.get(k(key))?.[1];

/** What the open chat's next message answers, as it reads now. */
export function replying(d: Desk): string | undefined {
  const key = d.openKey();
  if (key === undefined) return undefined;
  const id = replyTo(d, key);
  if (id === undefined) return undefined;
  const m = d.rows().find((r) => r.id === id);
  return m === undefined ? "a message not shown now" : replyLine(m);
}

export function cancelReply(d: Desk): void {
  const key = d.openKey();
  if (key !== undefined) {
    d.menu.replying.delete(k(key));
    draftMoved(d, key);
  }
  d.notify();
}

/** Chat `key`'s draft was kept: its reply is done. */
export function replied(d: Desk, key: ChatKey): void {
  if (d.menu.replying.delete(k(key))) draftMoved(d, key);
}

/** The projects now, or a chat no longer readable: their replies go. */
export function retainReplies(d: Desk, gone?: ChatKey): void {
  const ids = new Set(d.projects.map(([id]) => id));
  for (const [s, [key]] of [...d.menu.replying])
    if (!ids.has(key[0]) || (gone !== undefined && k(gone) === s)) {
      d.menu.replying.delete(s);
      draftMoved(d, key);
    }
}

/** The replies not sent yet (handed over with the drafts). */
export const replies = (d: Desk) => new Map(d.menu.replying);

/** Replies from the earlier sign-in of the same account. */
export function restoreReplies(d: Desk, given: Map<string, [ChatKey, string]>): void {
  for (const [key, id] of given.values()) replyToMessage(d, key, id);
}
