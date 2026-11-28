/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What to load, and when (crates/hitmeup-desktop src/bridge_net.rs): a frame
// or a connect marks a Target (the inbox, the open chat, a project's chat
// list or members); ONE refresher loads each marked target once however often
// it was marked, so a burst costs one request per target and a reconnect never
// waits for loads. A failed target waits the typed delay (the server's
// `retry_after_s` when longer than the backoff) before it is loaded again,
// and marks meanwhile wait with it. The loads are in load.ts.

import type { Client, ClientError } from "@hitmeup/client";
import type { Live } from "@hitmeup/desktop-core";
import { afterError, reconnectDelay } from "@hitmeup/desktop-core/src/follow.ts";
import type { ChatRowData, Event } from "../protocol.ts";
import { Queues } from "./queue.ts";

/** Something to load, or to keep the server's wait for. */
export type Target =
  | ["inbox"]
  | ["open"]
  | ["list", string]
  | ["members", string]
  | ["trace", string, string]
  | ["devices", string, string]
  | ["agent", string, string]
  | ["settings", string]
  | ["you"]
  | ["group", string, string]
  | ["collection", string, string]
  | ["create", string];

const keyOf = (t: Target) => JSON.stringify(t);

/** How much one inbox load asks for. */
export type Tuning = { inboxPage: number; inboxPages: number };
export const TUNING: Tuning = { inboxPage: 200, inboxPages: 100 };

/** A notify with one kept permit, as tokio's Notify. */
export class Notify {
  private permit = false;
  private waiters: (() => void)[] = [];
  notifyOne(): void {
    const w = this.waiters.shift();
    if (w) w();
    else this.permit = true;
  }
  /** Until notified (true), or until `stop` (false: the waiter is gone, no permit taken). */
  notified(stop?: AbortSignal): Promise<boolean> {
    if (this.permit) {
      this.permit = false;
      return Promise.resolve(true);
    }
    return new Promise((r) => {
      const w = () => r(true);
      this.waiters.push(w);
      stop?.addEventListener(
        "abort",
        () => {
          this.waiters = this.waiters.filter((x) => x !== w);
          r(false);
        },
        { once: true },
      );
    });
  }
}

type Wait = { failures: number; until?: number };

export class Net {
  private openRow: ChatRowData | undefined;
  private dirty = new Map<string, Target>();
  private waits = new Map<string, Wait>();
  private wake = new Notify();
  /** The stream should find the projects again (a project unknown or gone was seen). */
  readonly rediscover = new Notify();
  /** How many times the projects were found: a chat list asked before the latest finding is not taken. */
  epoch = 0;
  /** Work done in the order asked, per key. */
  readonly queues = new Queues();
  /** The person asked to try connecting again now. */
  readonly retryNow = new Notify();
  /** Uploads on their way, by file: the attempt that runs it and its stop. */
  readonly uploads = new Map<number, { attempt: number; stop: AbortController }>();
  /** Set when the desk is gone: every loop ends. */
  readonly closed = new AbortController();

  constructor(
    readonly client: Client,
    readonly tuning: Tuning,
    readonly live: Live,
    private readonly events: (e: Event) => void,
    readonly now: () => number = Date.now,
  ) {}

  send(e: Event): void {
    if (!this.closed.signal.aborted) this.events(e);
  }

  /** Live changed: the window gets its whole state. */
  changed(): void {
    this.send({ e: "changed", live: this.live.snapshot() });
  }

  setOpen(row: ChatRowData | undefined): void {
    this.openRow = row;
  }

  open(): ChatRowData | undefined {
    return this.openRow;
  }

  /** `what` failed with `e`: sign in again on an auth error, else say it. */
  failed(what: string, e: unknown): void {
    const err = e as ClientError;
    if (err.isAuth) this.send({ e: "sign_in", why: err.message });
    else this.send({ e: "status", line: `${what}: ${(e as Error).message}` });
  }

  /** Mark `targets` to load; the refresher wakes. */
  mark(...targets: Target[]): void {
    for (const t of targets) this.dirty.set(keyOf(t), t);
    this.wake.notifyOne();
  }

  /** When `t` may be loaded again (ms), if not now. */
  private waiting(t: Target): number | undefined {
    const until = this.waits.get(keyOf(t))?.until;
    return until !== undefined && until > this.now() ? until : undefined;
  }

  /** `t` loaded: no wait any more. */
  loaded(t: Target): void {
    this.waits.delete(keyOf(t));
  }

  /** How long `t` still waits (ms), if it does. */
  waitLeft(t: Target): number | undefined {
    const u = this.waiting(t);
    return u === undefined ? undefined : u - this.now();
  }

  /** `t` failed with `e`: it waits the typed delay, growing with the failures in a row; how long (ms). */
  hold(t: Target, e: unknown): number {
    const k = keyOf(t);
    const w = this.waits.get(k) ?? { failures: 0 };
    w.failures += 1;
    const next = afterError(e, w.failures);
    const d = next.kind === "retry" ? next.ms : reconnectDelay(w.failures);
    w.until = this.now() + d;
    this.waits.set(k, w);
    return d;
  }

  /** `t` failed with `e`: it waits the typed delay, then is marked again. */
  defer(t: Target, e: unknown): void {
    const d = this.hold(t, e);
    setTimeout(() => this.mark(t), d + 1);
  }

  /** Load what is marked, until nothing due is; a target that waits stays marked until its deferred mark. */
  async refresher(load: (t: Target) => Promise<void>): Promise<void> {
    while (!this.closed.signal.aborted) {
      await this.wake.notified();
      for (;;) {
        if (this.closed.signal.aborted) return;
        const due: Target[] = [];
        for (const [k, t] of this.dirty)
          if (this.waiting(t) === undefined) {
            due.push(t);
            this.dirty.delete(k);
          }
        if (due.length === 0) break;
        for (const t of due) await load(t);
      }
    }
  }

  /** Stop everything: the desk is gone. */
  close(): void {
    this.closed.abort();
    this.wake.notifyOne();
    this.retryNow.notifyOne();
    this.rediscover.notifyOne();
    for (const u of this.uploads.values()) u.stop.abort();
  }
}
