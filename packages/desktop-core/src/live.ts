/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the desktop shows live (crates/hitmeup-desktop-core/src/live.rs): the
// things for you (wake deliveries not yet acknowledged, oldest first) and the
// loaded chats.
//
// - Loads are authoritative and fenced (live-load.ts).
// - Each connect is a new epoch (`newEpoch`, then a `resync` change): loads
//   begun before it change nothing, and a cached chat is hidden until a load
//   of this epoch checked it again, so nothing that became unreadable while
//   away is shown.
// - The stream cursor belongs to one set of subscriptions; another set
//   starts without it.
// - Frames: `notice` / `message.created` with a notice add a thing for you;
//   `delivery.updated` to `acked` or `message.deleted` take it away;
//   `message.edited` / `updated` refresh its row; a loaded chat follows
//   created / edited / updated / deleted / pinned in `seq` order, each id
//   once.

import type { ServerError } from "@hitmeup/client";
import { at, type ForYou, fromNotice, insert, type Json, refresh, s } from "./live-rows.ts";

export type { ForYou, Json } from "./live-rows.ts";

/** A chat: its project and `kind:id`. */
export type ChatKey = readonly [project: string, chat: string];

/** The map key of a chat. */
export const keyText = (k: ChatKey) => `${k[0]}\n${k[1]}`;

/** What a frame changed, for the UI to redraw. */
export type Change =
  /** Nothing to redraw (a heartbeat, a frame for something not loaded). */
  | { kind: "none" }
  /** The things for you. */
  | { kind: "for_you" }
  /** This chat. */
  | { kind: "chat"; chat: ChatKey }
  /** Both. */
  | { kind: "both"; chat: ChatKey }
  /** A message came to a chat not loaded in this project: its place in the chat list may have changed. */
  | { kind: "activity"; project: string }
  /** A message was edited or deleted, whether or not a cache here held it: what shows its text elsewhere checks it again. */
  | { kind: "mutated"; project: string; message: string }
  /** The subscriptions the server confirmed. */
  | { kind: "subscribed"; subscriptions: string[] }
  /** (Re)connected, a new epoch: load the inbox and the open chats again. */
  | { kind: "resync" }
  /** The server refused something. */
  | { kind: "error"; error: ServerError };

const NONE: Change = { kind: "none" };

/** A cached chat and the epoch a load last checked it in. */
export interface Cached {
  key: ChatKey;
  msgs: Json[];
  epoch: number;
}

/** An open load: where its kept changes start, its epoch, and whether its owner still holds it. */
export interface Open {
  from: number;
  epoch: number;
  alive: { alive: boolean };
}

/** What a change may touch: all (live), or one load's target (a replay). */
export type Scope = { kind: "all" } | { kind: "for_you" } | { kind: "chat"; chat: ChatKey };

const forYouIn = (sc: Scope) => sc.kind === "all" || sc.kind === "for_you";
const chatIn = (sc: Scope, k: ChatKey) =>
  sc.kind === "all" || (sc.kind === "chat" && keyText(sc.chat) === keyText(k));

/** The chat key of message view `m`. */
export function keyOf(m: unknown): ChatKey {
  const chat = at(m, "chat");
  return [s(at(m, "project_id")), `${s(at(chat, "kind"))}:${s(at(chat, "id"))}`];
}

/** A frame's error as the server gave it. */
export function serverError(frame: unknown): ServerError {
  const e = at(frame, "error");
  if (typeof at(e, "code") === "string" && typeof at(e, "message") === "string") {
    const o = e as Json;
    return {
      code: o.code as string,
      message: o.message as string,
      hint: typeof o.hint === "string" ? o.hint : null,
      retryable: o.retryable === true,
      refetch: o.refetch === true,
      retry_after_s: Number.isSafeInteger(o.retry_after_s) ? (o.retry_after_s as number) : null,
      docs: typeof o.docs === "string" ? o.docs : null,
      status: 0,
    } as ServerError;
  }
  return {
    code: "client.protocol",
    message: `an error frame without an error: ${JSON.stringify(frame)}`,
    hint: null,
    retryable: false,
    refetch: false,
    retry_after_s: null,
    docs: null,
    status: 0,
  } as ServerError;
}

const seqOf = (m: unknown) => {
  const v = at(m, "seq");
  return Number.isSafeInteger(v) ? (v as number) : Number.MAX_SAFE_INTEGER;
};

/** Put message view `m` into `list` by `seq`, replacing the same id. */
export function upsert(list: Json[], m: Json): void {
  const old = list.findIndex((x) => x.id === m.id);
  if (old >= 0) {
    list[old] = m;
    return;
  }
  const seq = seqOf(m);
  let i = 0;
  while (i < list.length && seqOf(list[i]) <= seq) i++;
  list.splice(i, 0, m);
}

function both(chat: ChatKey, shown: boolean, mine: boolean): Change {
  if (shown) return mine ? { kind: "both", chat } : { kind: "chat", chat };
  return mine ? { kind: "for_you" } : NONE;
}

/** The (project, message) an edit or a deletion frame is about, if it is one. */
export function mutation(frame: unknown): [string, string] | undefined {
  const data = at(frame, "data");
  const type = at(frame, "type");
  let id: unknown;
  if (type === "message.edited" || type === "message.updated") id = at(data, "id");
  else if (type === "message.deleted") id = at(data, "message_id");
  const project = at(frame, "project_id");
  if (typeof id !== "string" || typeof project !== "string") return undefined;
  return [project, id];
}

/** The live state and its stream frames; `Live` (live-load.ts) adds the loads. */
export class LiveCore {
  context: string | undefined;
  cursorAt: string | undefined;
  forYouRows: ForYou[] = [];
  readonly chats = new Map<string, Cached>();
  /** The changes applied while a load was open: (number, frame). */
  log: [number, unknown][] = [];
  /** How many changes were applied so far. */
  applied = 0;
  open: Open[] = [];
  /** The connect epoch. */
  epoch = 0;
  /** The last load (or drop) number given. */
  loads = 0;
  /** Each target's newest applied load (or drop) number. */
  readonly latest = new Map<string, number>();
  /** The caller's projects, once known: loads of others change nothing. */
  allowed: string[] | undefined;
  /** The inbox load stopped at its budget: more work is on the server. */
  forYouMore = false;
  /** This connect's inbox load applied. */
  forYouChecked = false;

  /** Follow `subs` from now on: the cursor stays only if it was for the same subscriptions. Whether there is one to resume. */
  setContext(subs: readonly string[]): boolean {
    const key = [...new Set(subs)].sort((a, b) => Number(a > b) - Number(a < b)).join("\n");
    if (this.context !== key) {
      this.context = key;
      this.cursorAt = undefined;
    }
    return this.cursorAt !== undefined;
  }

  /**
   * A new connect: loads begun before change nothing, cached chats stay
   * hidden until a load checks them again, and the things for you start
   * empty: only notices from now on and this epoch's inbox load fill them.
   */
  newEpoch(): void {
    this.epoch += 1;
    this.forYouRows = [];
    this.forYouMore = false;
    this.forYouChecked = false;
    this.prune();
  }

  /** The cursor to resume the stream after. */
  cursor(): string | undefined {
    return this.cursorAt;
  }

  /** The things for you, oldest first. */
  forYou(): readonly ForYou[] {
    return this.forYouRows;
  }

  /** How many things are for you in `projectId`. */
  forYouIn(projectId: string): number {
    return this.forYouRows.filter((f) => f.project_id === projectId).length;
  }

  /** Chat `key`'s loaded messages in `seq` order, if a load of this epoch checked it. */
  chat(key: ChatKey): readonly Json[] | undefined {
    const c = this.chats.get(keyText(key));
    return c !== undefined && c.epoch === this.epoch ? c.msgs : undefined;
  }

  /** Forget open loads of an earlier epoch or given up by their owner, and the kept changes nothing needs any more. */
  prune(): void {
    this.open = this.open.filter((o) => o.epoch === this.epoch && o.alive.alive);
    if (this.open.length === 0) {
      this.log = [];
      return;
    }
    const min = Math.min(...this.open.map((o) => o.from));
    this.log = this.log.filter(([n]) => n > min);
  }

  /** Apply one stream frame: what changed. */
  apply(frame: unknown): Change {
    const c = at(frame, "cursor");
    if (typeof c === "string") this.cursorAt = c;
    const type = at(frame, "type");
    if (type === "subscribed") {
      const subs = at(frame, "subscriptions");
      return { kind: "subscribed", subscriptions: Array.isArray(subs) ? subs.map(s) : [] };
    }
    if (type === "error") {
      const error = serverError(frame);
      if (error.code === "stream.cursor_expired") this.cursorAt = undefined;
      return { kind: "error", error };
    }
    if (type === "heartbeat") return NONE;
    this.applied += 1;
    this.prune();
    if (this.open.length > 0) this.log.push([this.applied, structuredClone(frame)]);
    return this.change(frame, { kind: "all" });
  }

  /** A change frame, to what `scope` allows (a replay touches only its load's target). */
  change(frame: unknown, scope: Scope): Change {
    const pid = s(at(frame, "project_id"));
    const data = at(frame, "data") as Json;
    const type = at(frame, "type");
    if (type === "notice") {
      return forYouIn(scope) && insert(this.forYouRows, fromNotice(data))
        ? { kind: "for_you" }
        : NONE;
    }
    if (type === "message.created") {
      const key = keyOf(data);
      const c = this.chats.get(keyText(key));
      const shown = c !== undefined && chatIn(scope, key);
      if (shown) upsert(c.msgs, structuredClone(data));
      const notice = at(frame, "notice");
      const mine =
        forYouIn(scope) &&
        notice !== null &&
        typeof notice === "object" &&
        !Array.isArray(notice) &&
        insert(this.forYouRows, fromNotice(notice));
      const out = both(key, shown, mine);
      return out.kind === "none" && scope.kind === "all" ? { kind: "activity", project: pid } : out;
    }
    if (type === "message.edited" || type === "message.updated") {
      const key = keyOf(data);
      const c = this.chats.get(keyText(key));
      const shown = c !== undefined && chatIn(scope, key) && c.msgs.some((m) => m.id === data.id);
      if (shown) upsert(c.msgs, structuredClone(data));
      const mine = forYouIn(scope) && refresh(this.forYouRows, data);
      return both(key, shown, mine);
    }
    if (type === "message.deleted" || type === "message.pinned")
      return this.#changed(pid, data, scope);
    if (type === "delivery.updated" && at(data, "state") === "acked" && forYouIn(scope)) {
      return this.dropForYou(pid, s(at(data, "message_id"))) ? { kind: "for_you" } : NONE;
    }
    return NONE;
  }

  dropForYou(projectId: string, messageId: string): boolean {
    const n = this.forYouRows.length;
    this.forYouRows = this.forYouRows.filter(
      (f) => !(f.project_id === projectId && f.message_id === messageId),
    );
    return n !== this.forYouRows.length;
  }

  /** A deletion or a pin of message `data.message_id` in project `pid`. */
  #changed(pid: string, data: Json, scope: Scope): Change {
    const id = s(data.message_id);
    const deleted = (data.deleted ?? null) !== null;
    const mine = deleted && forYouIn(scope) && this.dropForYou(pid, id);
    let hit: ChatKey | undefined;
    for (const c of this.#sorted()) {
      if (c.key[0] !== pid || !chatIn(scope, c.key)) continue;
      const m = c.msgs.find((x) => x.id === id);
      if (m === undefined) continue;
      if (deleted) {
        Object.assign(m, { body: null, refs: [], attachments: [], pinned: false });
        m.deleted = structuredClone(data.deleted);
      } else {
        m.pinned = structuredClone(data.pinned ?? null);
      }
      hit = c.key;
    }
    if (hit !== undefined) return both(hit, true, mine);
    return mine ? { kind: "for_you" } : NONE;
  }

  /** The cached chats in key order (as Rust's BTreeMap walks them). */
  #sorted(): Cached[] {
    return [...this.chats.entries()]
      .sort(([a], [b]) => Number(a > b) - Number(a < b))
      .map(([, c]) => c);
  }

  /** Every chat a load of this epoch checked, with its messages (a copy: what "jump anywhere" searches). */
  loaded(): [ChatKey, Json[]][] {
    return this.#sorted()
      .filter((c) => c.epoch === this.epoch)
      .map((c) => [c.key, structuredClone(c.msgs)]);
  }

  /** How many changes are kept for open loads (none when none is open). */
  kept(): number {
    return this.log.length;
  }
}
