/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Authoritative loads into the live state
// (crates/hitmeup-desktop-core/src/live_load.rs).
//
// 1. Subscribe first (the follower does; each connect starts a new epoch),
//    then `beginInbox` / `beginChat`, then send the request: every change
//    the stream applies from then on is kept for the load.
// 2. Finish with what the server answered: it REPLACES what its target
//    covers (the whole inbox; a chat page's `seq` range, or the whole chat
//    when its cache is from an earlier epoch), then the kept changes are
//    applied again on top, to that target only.
// 3. A finish changes nothing when it is stale: from an earlier epoch, or
//    its target got a newer load or was dropped after it began. A load given
//    up unfinished (`abandon`) keeps nothing from then on. Rust notices a
//    dropped load by itself; here its owner gives it up.

import { type ChatKey, type Json, keyText, LiveCore, upsert } from "./live.ts";
import { type ForYou, fromItem, insert } from "./live-rows.ts";
import { fill, type Snapshot, snapshotOf } from "./live-snapshot.ts";

/** What a load replaces: the things for you (`GET /v1/inbox`), or one chat's page. */
export type Target = { kind: "inbox" } | { kind: "chat"; chat: ChatKey };

const targetText = (t: Target) => (t.kind === "inbox" ? "inbox" : `chat\n${keyText(t.chat)}`);

/**
 * How a chat load ended (`settleChat`): its page is the chat now; the chat
 * can no longer be read (dropped); not loaded this time (try again); or a
 * newer load (or drop) owns the chat (nothing changed).
 */
export type Settled = "loaded" | "gone" | "retry" | "stale";

/** An open load: finish it with its answer, or abandon it. */
export class Load {
  constructor(
    readonly id: number,
    readonly from: number,
    readonly epoch: number,
    readonly target: Target,
    readonly alive: { alive: boolean },
  ) {}
}

const seq = (m: unknown): number | undefined => {
  const v = (m as Json | null)?.seq;
  return Number.isSafeInteger(v) ? (v as number) : undefined;
};

/** The live state with its loads. */
export class Live extends LiveCore {
  /** The whole state as plain JSON data, for the window's copy. */
  snapshot(): Snapshot {
    return snapshotOf(this);
  }

  /** A live state equal to the one `data` was taken of: `Live.from(d).snapshot()` deep-equals `d`. */
  static from(data: Snapshot): Live {
    return fill(new Live(), data);
  }

  /** Start loading the inbox: call it BEFORE sending the request. */
  beginInbox(): Load {
    return this.#begin({ kind: "inbox" });
  }

  /** Start loading chat `key`: call it BEFORE sending the request. */
  beginChat(key: ChatKey): Load {
    return this.#begin({ kind: "chat", chat: key });
  }

  #begin(target: Target): Load {
    this.loads += 1;
    const alive = { alive: true };
    this.open.push({ from: this.applied, epoch: this.epoch, alive });
    return new Load(this.loads, this.applied, this.epoch, target, alive);
  }

  /** The load failed or was given up: nothing changes. */
  abandon(load: Load): void {
    load.alive.alive = false;
    this.prune();
  }

  /** Whether `load` may still change its target. */
  #current(load: Load): boolean {
    const newer = this.latest.get(targetText(load.target));
    return load.epoch === this.epoch && (newer === undefined || newer < load.id);
  }

  /** The changes kept since `load` began. */
  #since(load: Load): unknown[] {
    return this.log.filter(([n]) => n > load.from).map(([, f]) => structuredClone(f));
  }

  /** Whether `project` is one of the caller's (or they are not known). */
  #allows(project: string): boolean {
    return this.allowed === undefined || this.allowed.includes(project);
  }

  /**
   * Finish an inbox load with all its `pages`: they ARE the things for you,
   * then the changes since apply to them. With `more`, the load stopped at
   * its budget: more work is on the server (said, never retried as if it
   * failed). Whether it applied.
   */
  finishInbox(load: Load, pages: readonly unknown[], more = false): boolean {
    if (load.target.kind !== "inbox" || !this.#current(load)) {
      this.abandon(load);
      return false;
    }
    const rows: ForYou[] = [];
    for (const page of pages) {
      const items = (page as Json | null)?.items;
      for (const i of Array.isArray(items) ? items : []) {
        const f = fromItem(i);
        if (f !== undefined) insert(rows, f);
      }
    }
    this.forYouRows = rows;
    for (const f of this.#since(load)) this.change(f, { kind: "for_you" });
    const allowed = this.allowed;
    this.forYouRows = this.forYouRows.filter(
      (f) => allowed === undefined || allowed.includes(f.project_id),
    );
    this.forYouMore = more;
    this.forYouChecked = true;
    this.latest.set("inbox", load.id);
    this.abandon(load);
    return true;
  }

  /**
   * Finish a chat load: `page` (asked `before` that seq, or the newest page
   * when undefined) replaces what the chat had in its range (all of it when
   * its cache is from an earlier epoch), then the changes since apply to
   * this chat. Whether it applied.
   */
  finishChat(load: Load, page: unknown, before?: number): boolean {
    const t = load.target;
    if (t.kind !== "chat" || !this.#current(load) || !this.#allows(t.chat[0])) {
      this.abandon(load);
      return false;
    }
    const key = t.chat;
    const raw = (page as Json | null)?.items;
    const items = (Array.isArray(raw) ? raw : []) as Json[];
    const seqs = items.map(seq).filter((x): x is number => x !== undefined);
    const lo = seqs.length > 0 ? Math.min(...seqs) : Number.MIN_SAFE_INTEGER;
    const hi = before ?? Number.MAX_SAFE_INTEGER;
    let cached = this.chats.get(keyText(key));
    if (cached === undefined) {
      cached = { key, msgs: [], epoch: this.epoch };
      this.chats.set(keyText(key), cached);
    } else if (cached.epoch !== this.epoch) {
      // Not checked since the reconnect: nothing of it is kept.
      cached.msgs = [];
      cached.epoch = this.epoch;
    }
    cached.msgs = cached.msgs.filter((m) => {
      const s = seq(m) ?? Number.MAX_SAFE_INTEGER;
      return s < lo || s >= hi;
    });
    for (const m of items) upsert(cached.msgs, structuredClone(m));
    for (const f of this.#since(load)) this.change(f, { kind: "chat", chat: key });
    this.latest.set(targetText(t), load.id);
    this.abandon(load);
    return true;
  }

  /**
   * Settle chat load `load` with its answer: its page, or a refusal (`gone`:
   * true for a definite loss of access, else to try again). Only a load that
   * still owns its chat changes it or has anything to say: an answer of an
   * older load is `stale`.
   */
  settleChat(load: Load, answer: { page: unknown } | { gone: boolean }): Settled {
    if ("page" in answer) return this.finishChat(load, answer.page) ? "loaded" : "stale";
    const t = load.target;
    if (t.kind !== "chat") {
      this.abandon(load);
      return "stale";
    }
    const owns = this.#current(load);
    this.abandon(load);
    if (!owns) return "stale";
    if (!answer.gone) return "retry";
    this.dropChat(t.chat);
    return "gone";
  }

  /** The caller may no longer read chat `key`: it is no longer loaded, and a load begun before this changes nothing. */
  dropChat(key: ChatKey): void {
    this.chats.delete(keyText(key));
    this.loads += 1;
    this.latest.set(targetText({ kind: "chat", chat: key }), this.loads);
  }

  /**
   * The caller's projects are now `keep`: the chats and the things for you of
   * any other project are gone, and a load of them begun before this changes
   * nothing.
   */
  retainProjects(keep: readonly string[]): void {
    for (const c of [...this.chats.values()]) if (!keep.includes(c.key[0])) this.dropChat(c.key);
    this.forYouRows = this.forYouRows.filter((f) => keep.includes(f.project_id));
    // Loads begun before this, of chats not cached yet or of the whole
    // inbox, keep nothing of the others either.
    this.allowed = [...keep];
  }
}
