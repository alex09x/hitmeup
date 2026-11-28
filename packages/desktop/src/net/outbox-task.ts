/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The outbox's task (crates/hitmeup-desktop src/bridge_outbox.rs). A message
// is kept (saved) or refused with why AT ONCE: the outbox is changed only
// between requests, never while one is out (nextTry / settle). The window gets
// the entries after every change. An outbox that cannot be opened (another app
// holds it, an unreadable file) says why, and is opened again until it can be.
// Before anything goes, the earlier sign-ins of this account noted on this
// computer are taken over, newest first, so the oldest messages end up first.

import { messages } from "@hitmeup/client";
import { type Answer, Outbox } from "@hitmeup/desktop-core";
import { done, pending } from "@hitmeup/desktop-core/src/takeover.ts";
import { type Cmd, no, type OutboxAction, ok } from "../protocol.ts";
import { type Net, Notify } from "./net.ts";

/** Settled entries are forgotten after a day. */
const KEEP_DONE_MS = 24 * 3_600_000;
/** How often an outbox that could not be opened is tried again. */
const REOPEN_MS = 5_000;
/** The longest sleep with nothing due. */
const IDLE_MS = 60_000;
/** The wait after the outbox could not be changed (a disk error). */
const AFTER_ERROR_MS = 5_000;
/** How long a lock held by this device's previous worker is waited for. */
const HANDOVER_MS = 5_000;

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Who this outbox is. */
export type OutboxWho = { server: string; device: string; me: string };

export class OutboxTask {
  private outbox: { ok: true; o: Outbox } | { ok: false; why: string } = {
    ok: false,
    why: "not open yet",
  };
  private kick = new Notify();
  /** Whether the window was told a takeover holds sending. */
  private holding = false;
  /** Commands asked before the outbox was open: they wait, none is refused. */
  private queue: Cmd[] = [];
  private ready = false;

  constructor(
    private readonly net: Net,
    private readonly dir: string,
    private readonly who: OutboxWho,
  ) {}

  private open(): Outbox {
    const o = Outbox.open(this.dir, this.who.device, this.who.me);
    o.forgetDone(this.net.now() - KEEP_DONE_MS);
    return o;
  }

  /** Opened patiently first: a worker of this same device being replaced may still hold the lock a moment. */
  async start(): Promise<void> {
    const until = this.net.now() + HANDOVER_MS;
    for (;;) {
      try {
        this.outbox = { ok: true, o: this.open() };
        break;
      } catch (e) {
        if (msg(e).includes("open already") && this.net.now() < until) await pause(100);
        else {
          this.outbox = { ok: false, why: msg(e) };
          break;
        }
      }
    }
    this.publish();
    this.takeOver();
    this.ready = true;
    for (const c of this.queue.splice(0)) this.command(c);
    void this.flusher();
  }

  /** The desk is gone: the outbox's lock goes with it. */
  close(): void {
    if (this.outbox.ok) this.outbox.o.close();
    this.outbox = { ok: false, why: "closed" };
    this.kick.notifyOne();
  }

  /** Say why sending is held, or that it no longer is. */
  private hold(why: string | undefined): void {
    const was = this.holding;
    this.holding = why !== undefined;
    if (why !== undefined || was)
      this.net.send(why === undefined ? { e: "takeover" } : { e: "takeover", why });
  }

  /** Take over every earlier device of this account still noted; whether sending must still wait. */
  private takeOver(): boolean {
    const { server, me, device } = this.who;
    let chain: string[];
    try {
      chain = pending(this.dir, server, me, device);
    } catch (e) {
      this.hold(`Cannot read which earlier sign-ins left messages, so nothing is sent: ${msg(e)}`);
      return true;
    }
    for (const old of [...chain].reverse()) {
      try {
        const n = this.with((o) => o.adopt(old));
        done(this.dir, server, me, old);
        if (n > 0)
          this.net.send({
            e: "status",
            line: `${n} unsent message(s) from an earlier sign-in are here`,
          });
        this.publish();
      } catch (e) {
        this.hold(
          `The unsent messages of an earlier sign-in are not here yet, so nothing is sent: ${msg(e)}`,
        );
        return true;
      }
    }
    this.hold(undefined);
    return false;
  }

  /** The person gives the takeovers up: this device's messages go. */
  private giveUpTakeover(): void {
    const { server, me, device } = this.who;
    let chain: string[] = [];
    try {
      chain = pending(this.dir, server, me, device);
    } catch {
      // Nothing readable to give up.
    }
    for (const old of chain)
      try {
        done(this.dir, server, me, old);
      } catch (e) {
        this.net.send({ e: "status", line: `outbox: ${msg(e)}` });
      }
    this.hold(undefined);
  }

  /** `f` on the outbox, or throws why there is none. */
  private with<T>(f: (o: Outbox) => T): T {
    if (!this.outbox.ok) throw new Error(`sending is off: ${this.outbox.why}`);
    return f(this.outbox.o);
  }

  /** The window learns the entries now. */
  private publish(): void {
    this.net.send({
      e: "outbox",
      result: this.outbox.ok ? ok([...this.outbox.o.entries()]) : no(this.outbox.why),
    });
  }

  command(cmd: Cmd): void {
    if (!this.ready) {
      this.queue.push(cmd);
      return;
    }
    const now = this.net.now();
    if (cmd.c === "send") {
      let result: ReturnType<typeof ok<string>> | ReturnType<typeof no<string>>;
      try {
        result = ok(this.with((o) => o.addAs(cmd.submission, cmd.project, cmd.request, now)));
      } catch (e) {
        result = no(msg(e));
      }
      this.net.send({ e: "kept", submission: cmd.submission, result });
    } else if (cmd.c === "outbox") {
      if (!this.act(cmd.action, now)) return;
    } else return;
    this.publish();
    this.kick.notifyOne();
  }

  /** The person's action on an entry; false when nothing is to publish. */
  private act(a: OutboxAction, now: number): boolean {
    if (a.act === "give_up_takeover") {
      this.giveUpTakeover();
      return true;
    }
    try {
      // The window learned a DM's id for its name: one order. Quiet when nothing was addressed by that name.
      if (a.act === "alias") return this.with((o) => o.alias(a.project, a.name, a.id));
      const done = this.with((o) => {
        if (a.act === "retry") return o.retry(a.id, now);
        if (a.act === "stop") return o.stop(a.id, now);
        if (a.act === "resend") return o.resend(a.id, now) !== undefined;
        return o.cancel(a.id);
      });
      if (!done)
        this.net.send({ e: "status", line: `outbox: ${a.act} ${a.id} does not apply to it now` });
    } catch (e) {
      this.net.send({ e: "status", line: `outbox: ${msg(e)}` });
    }
    return true;
  }

  /** One pass: each due head once, the outbox free while a request is out; whether it went without a local error. */
  private async pass(): Promise<boolean> {
    const tried: string[] = [];
    for (;;) {
      let t: ReturnType<Outbox["nextTry"]>;
      try {
        t = this.with((o) => o.nextTry(this.net.now(), tried));
      } catch (e) {
        this.net.send({ e: "status", line: `outbox: ${msg(e)}` });
        return false;
      }
      if (t === undefined) return true;
      const tr = t;
      tried.push(tr.id);
      this.publish();
      let answer: Answer;
      try {
        answer = {
          ok: true,
          value: await messages.send(this.net.client, tr.project, tr.request, tr.id),
        };
      } catch (error) {
        answer = { ok: false, error };
      }
      try {
        this.with((o) => o.settle(tr, answer, this.net.now()));
      } catch (e) {
        this.publish();
        this.net.send({ e: "status", line: `outbox: ${msg(e)}` });
        return false;
      }
      this.publish();
    }
  }

  /** Send what is due as it becomes due, or when kicked. */
  private async flusher(): Promise<void> {
    while (!this.net.closed.signal.aborted) {
      if (!this.outbox.ok) {
        if (this.outbox.why === "closed") return;
        await pause(REOPEN_MS);
        try {
          this.outbox = { ok: true, o: this.open() };
          this.publish();
        } catch {
          // Tried again in a moment.
        }
        continue;
      }
      // While an earlier queue is not here, nothing goes: a newer message never overtakes an older one.
      const adopting = this.takeOver();
      const clean = adopting ? true : await this.pass();
      this.publish();
      let wait = AFTER_ERROR_MS;
      if (adopting) wait = REOPEN_MS;
      else if (clean) {
        const due = this.outbox.ok ? this.outbox.o.nextDue() : undefined;
        wait = due === undefined ? IDLE_MS : Math.min(Math.max(due - this.net.now(), 0), 60_000);
      }
      const stop = new AbortController();
      await Promise.race([pause(wait), this.kick.notified(stop.signal)]);
      stop.abort();
    }
  }
}
