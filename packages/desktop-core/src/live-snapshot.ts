/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The live state as plain JSON data, for the window's copy: the network
// side holds the real live state (Rust's bridge thread) and sends a
// snapshot after each change; the window builds an equal state from it
// (Rust shares one `Arc<Mutex<Live>>` between the two). No Map or class
// instance is inside a snapshot.

import type { ChatKey, Json, LiveCore } from "./live.ts";
import { keyText } from "./live.ts";
import type { ForYou } from "./live-rows.ts";

/** The whole live state, as JSON data. */
export interface Snapshot {
  context: string | null;
  cursor: string | null;
  for_you: ForYou[];
  chats: { key: [string, string]; msgs: Json[]; epoch: number }[];
  /** The changes kept for open loads: (number, frame). */
  log: [number, unknown][];
  applied: number;
  /** The open loads: where their kept changes start, their epoch, whether their owner still holds them. */
  open: { from: number; epoch: number; alive: boolean }[];
  epoch: number;
  loads: number;
  /** Each target's newest applied load (or drop) number, by its key text. */
  latest: [string, number][];
  allowed: string[] | null;
  for_you_more: boolean;
  for_you_checked: boolean;
}

/** `l` as JSON data (a deep copy: later changes of `l` do not reach it). */
export function snapshotOf(l: LiveCore): Snapshot {
  return structuredClone({
    context: l.context ?? null,
    cursor: l.cursorAt ?? null,
    for_you: l.forYouRows,
    chats: [...l.chats.values()].map((c) => ({
      key: [c.key[0], c.key[1]] as [string, string],
      msgs: c.msgs,
      epoch: c.epoch,
    })),
    log: l.log,
    applied: l.applied,
    open: l.open.map((o) => ({ from: o.from, epoch: o.epoch, alive: o.alive.alive })),
    epoch: l.epoch,
    loads: l.loads,
    latest: [...l.latest.entries()],
    allowed: l.allowed ?? null,
    for_you_more: l.forYouMore,
    for_you_checked: l.forYouChecked,
  });
}

/** Fill the empty `l` from snapshot `data` (a deep copy: `data` stays as it was). */
export function fill<T extends LiveCore>(l: T, data: Snapshot): T {
  const d = structuredClone(data);
  if (d.context !== null) l.context = d.context;
  if (d.cursor !== null) l.cursorAt = d.cursor;
  l.forYouRows = d.for_you;
  for (const c of d.chats) {
    const key: ChatKey = [c.key[0], c.key[1]];
    l.chats.set(keyText(key), { key, msgs: c.msgs, epoch: c.epoch });
  }
  l.log = d.log;
  l.applied = d.applied;
  l.open = d.open.map((o) => ({ from: o.from, epoch: o.epoch, alive: { alive: o.alive } }));
  l.epoch = d.epoch;
  l.loads = d.loads;
  for (const [k, v] of d.latest) l.latest.set(k, v);
  if (d.allowed !== null) l.allowed = d.allowed;
  l.forYouMore = d.for_you_more;
  l.forYouChecked = d.for_you_checked;
  return l;
}
