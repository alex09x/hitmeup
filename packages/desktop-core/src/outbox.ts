/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Messages written on this device and not yet settled with the server
// (crates/hitmeup-desktop-core/src/outbox.rs and outbox_adopt.rs), kept in
// `<dir>/outbox-<device>.json` (0600) so a restart loses none.
//
// - One writer: an open outbox holds an OS lock on `outbox-<device>.lock`;
//   a second open of it fails visibly (another device has its own).
// - Every change is saved before it takes effect in memory: an error leaves
//   the outbox as it was.
// - Each entry's id is its `Idempotency-Key`. The server remembers a key for
//   24 hours, so a request it may have accepted is tried again automatically
//   only within AUTO_RETRY_MS of its first try; then it is `uncertain`,
//   never silently sent again under that key.
// - The first try is saved BEFORE the request goes out: an entry tried once
//   (even if the app stopped mid-request) is never "not sent", and cancel
//   takes only entries never tried or refused for good.
// - Sending is in outbox-send.ts.

import { join } from "node:path";
import { files } from "@hitmeup/client";
import { isUlid, ulid } from "@hitmeup/proto";
import { type Lock, tryLock } from "./outbox-lock.ts";
import { route } from "./outbox-route.ts";
import { flush, nextTry, settle } from "./outbox-send.ts";
import {
  type Answer,
  Entries,
  type Entry,
  type Flushed,
  holds,
  type Sender,
  type Try,
  waiting,
} from "./outbox-types.ts";

/** A new outbox id (also its `Idempotency-Key`). */
export const newId = () => ulid();

/** A file name part made only of safe characters. */
const safe = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_");

const copy = (es: readonly Entry[]): Entry[] => structuredClone(es) as Entry[];

/** The outbox of one signed-in device. */
export class Outbox {
  /** Entries with a try in flight (not saved: a restart has none). */
  readonly busy: string[] = [];
  /** Ids cancelled in this run (a late copy of their submission is not kept again). */
  readonly #cancelled: string[] = [];
  #entries: Entry[];

  private constructor(
    readonly dir: string,
    readonly name: string,
    readonly me: string,
    entries: Entry[],
    readonly lock: Lock,
  ) {
    this.#entries = entries;
  }

  /**
   * The outbox of device `deviceId` (user `me`), kept in `dir`; an error if
   * it is open already (in this process or another).
   */
  static open(dir: string, deviceId: string, me: string): Outbox {
    files.createDir(dir);
    const base = `outbox-${safe(deviceId)}`;
    const lock = tryLock(
      join(dir, `${base}.lock`),
      "this outbox is open already (another window or app)",
    );
    try {
      const name = `${base}.json`;
      const raw = files.loadJson(dir, name);
      const parsed =
        raw === undefined ? { success: true as const, data: [] } : Entries.safeParse(raw);
      if (!parsed.success)
        throw new Error(`${join(dir, name)} is damaged: ${parsed.error.message}`);
      return new Outbox(dir, name, me, parsed.data, lock);
    } catch (e) {
      lock.release();
      throw e;
    }
  }

  /** Let the outbox go: its lock with it. */
  close(): void {
    this.lock.release();
  }

  /** Every entry, oldest first. */
  entries(): readonly Entry[] {
    return this.#entries;
  }

  /** Entry `id`. */
  get(id: string): Entry | undefined {
    return this.#entries.find((e) => e.id === id);
  }

  /** Save `next`, then make it the outbox (nothing changes on an error). */
  commit(next: Entry[]): void {
    files.save(this.dir, this.name, JSON.stringify(next, null, 2));
    this.#entries = next;
  }

  /** The entries with entry `id` changed by `f` (undefined: no such entry, or `f` declined). */
  changed(id: string, f: (e: Entry) => boolean): Entry[] | undefined {
    const next = copy(this.#entries);
    const e = next.find((x) => x.id === id);
    return e !== undefined && f(e) ? next : undefined;
  }

  /**
   * Keep `request` for project `project` (its id, as the chat list and
   * `/v1/me` give it: a name could name the same project differently, and
   * the order is kept per project), due at once: its id.
   */
  add(project: string, request: unknown, now: number): string {
    return this.addAs(newId(), project, request, now);
  }

  /**
   * `add` under id `id` (from `newId`), made by the writer for one
   * submission: the same submission kept again is kept once; one cancelled
   * in this run is not kept again.
   */
  addAs(id: string, project: string, request: unknown, now: number): string {
    if (!isUlid(id)) throw new Error(`an outbox id is a ULID, not ${JSON.stringify(id)}`);
    if (this.get(id) !== undefined) return id;
    if (this.#cancelled.includes(id)) throw new Error("this message was discarded");
    if (!isUlid(project)) {
      throw new Error(`the outbox takes a project id, not ${JSON.stringify(project)}`);
    }
    const chat = (request as Record<string, unknown> | null)?.chat;
    if (typeof chat !== "string") throw new Error("a message needs its chat");
    const next = copy(this.#entries);
    next.push({
      id,
      project: project.toUpperCase(),
      request,
      route: route(chat, this.me),
      created_at: now,
      first_try_at: null,
      state: waiting(now),
    });
    this.commit(next);
    return id;
  }

  /** Cancel entry `id` if it surely is not on the server: never tried, or refused for good. Whether it went. */
  cancel(id: string): boolean {
    const gone = (e: Entry) =>
      e.id === id &&
      ((e.state.state === "waiting" && e.first_try_at === null) || e.state.state === "failed");
    if (!this.#entries.some(gone)) return false;
    this.commit(this.#entries.filter((e) => !gone(e)));
    this.#cancelled.push(id);
    return true;
  }

  /** Try a refused entry `id` again now with the same key (a refusal left nothing on the server). Whether it will be. */
  retry(id: string, now: number): boolean {
    const next = this.changed(id, (e) => {
      if (e.state.state !== "failed") return false;
      e.first_try_at = null;
      e.state = waiting(now);
      return true;
    });
    if (next === undefined) return false;
    this.commit(next);
    return true;
  }

  /** Stop trying entry `id` (tried, not settled): it stays visible as "may have been sent" and no longer holds its chat. Whether it did. */
  stop(id: string, now: number): boolean {
    const next = this.changed(id, (e) => {
      const s = e.state;
      const open =
        (s.state === "uncertain" && !s.released) ||
        (s.state === "waiting" && e.first_try_at !== null);
      if (open) {
        e.state = {
          state: "uncertain",
          why: "stopped: it may have been sent",
          at: now,
          released: true,
        };
      }
      return open;
    });
    if (next === undefined) return false;
    this.commit(next);
    return true;
  }

  /**
   * Send uncertain entry `id` again as a NEW message (a new key: it may make
   * a second copy, which the person chose), released at once: the new
   * entry's id.
   */
  resend(id: string, now: number): string | undefined {
    const old = this.get(id);
    if (old === undefined || old.state.state !== "uncertain") return undefined;
    const fresh = newId();
    const next = copy(this.#entries);
    for (const e of next) if (e.id === id && e.state.state === "uncertain") e.state.released = true;
    next.push({
      ...structuredClone(old),
      id: fresh,
      created_at: now,
      first_try_at: null,
      state: waiting(now),
    });
    this.commit(next);
    return fresh;
  }

  /** Drop settled entries (sent, proposed, released uncertain) from before `before` (ms): how many. */
  forgetDone(before: number): number {
    const old = (e: Entry) => {
      const s = e.state;
      if (s.state === "sent" || s.state === "proposed") return s.at < before;
      return s.state === "uncertain" && s.released && s.at < before;
    };
    const next = this.#entries.filter((e) => !old(e));
    const gone = this.#entries.length - next.length;
    if (gone > 0) this.commit(next);
    return gone;
  }

  /** When a flush next has work (ms): the earliest head of a chat that waits, if any. */
  nextDue(): number | undefined {
    const held = new Set<string>();
    let due: number | undefined;
    for (const e of this.#entries) {
      const chat = JSON.stringify([e.project, e.route]);
      if (held.has(chat)) continue;
      if (e.state.state === "waiting") due = Math.min(due ?? e.state.next_at, e.state.next_at);
      if (holds(e)) held.add(chat);
    }
    return due;
  }

  /**
   * Chat `name` (`dm:@bob`) of `project` IS chat `id` (that DM's id, as the
   * chat list proved one-to-one): their entries keep one order from now on.
   * Only the order key changes. Whether any did.
   */
  alias(project: string, name: string, id: string): boolean {
    const from = route(name, this.me);
    const to = route(id, this.me);
    if (from === to) return false;
    const next = copy(this.#entries);
    let changed = false;
    for (const e of next) {
      if (e.project === project && e.route === from) {
        e.route = to;
        changed = true;
      }
    }
    if (changed) this.commit(next);
    return changed;
  }

  /**
   * Take over the unsettled entries of earlier device `old` of the same
   * account (the caller checked the server and the account), in front of
   * this device's: how many. An error if that outbox is still open.
   */
  adopt(old: string): number {
    const theirs = Outbox.open(this.dir, old, this.me);
    try {
      if (theirs.name === this.name) return 0;
      const take = theirs
        .entries()
        .filter((e) => e.state.state !== "sent" && e.state.state !== "proposed")
        .filter((e) => this.get(e.id) === undefined);
      if (take.length > 0) this.commit([...copy(take), ...copy(this.#entries)]);
      // Saved here first: only then does the earlier file go, while its lock is held.
      files.remove(this.dir, theirs.name);
      return take.length;
    } finally {
      theirs.close();
    }
  }

  /** The oldest due head of a chat to try at `now`, its try saved first (outbox-send.ts). */
  nextTry(now: number, skip: readonly string[] = []): Try | undefined {
    return nextTry(this, now, skip);
  }

  /** Settle try `t` with the server's `answer` at `now`: the state it gave the entry (outbox-send.ts). */
  settle(t: Try, answer: Answer, now: number) {
    return settle(this, t, answer, now);
  }

  /** Send each chat's due head through `to`, oldest first (outbox-send.ts). */
  flush(to: Sender, clock: () => number): Promise<Flushed> {
    return flush(this, to, clock);
  }
}
