/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the window's root starts (crates/hitmeup-desktop src/root.rs Starter):
// the network sides, here over the line to the network process (a test gives
// its own). Each answer comes back to the request that asked it.

import type { FromHost, Line, ToHost } from "../host.ts";
import { type Cmd, type Event, NETWORK_STOPPED, type Res, type Who } from "../protocol.ts";
import type { SignInPort } from "./signin.ts";

/** A desk's side of its network worker. */
export type DeskPort = {
  send: (c: Cmd) => void;
  onEvent: (f: (e: Event) => void) => void;
  stop: () => void;
};

export interface Starter {
  /** The desk's worker for sign-in `who`, the current one (it takes over the outboxes noted for its account first). */
  desk(who: Who): DeskPort;
  /** Note sign-in `who`'s device as signed out: its outbox is for the next sign-in of the same account. */
  handOver(who: Who): Promise<Res<null>>;
  /** The first run's worker. */
  signIn(): SignInPort;
  /** Stage the current sign-in trusting the CA file at `path` (none: the system's only): a commit puts it in place. */
  stageCa(path: string | undefined): Promise<{ result: Res<Who>; commit: () => Promise<Res<Who>> }>;
  /** Star a project or not: the favorites now. */
  star(project: string, on: boolean): Promise<Res<string[]>>;
  /** Keep the appearance chosen: kept, or why not. */
  keepAppearance(value: string): Promise<Res<null>>;
  /** Why the network side is gone (nothing can start a desk), if it is. */
  gone?(): string | undefined;
}

/** The real network sides, over `line`. */
export class HostStarter implements Starter {
  private desks = 0;
  private reqs = 0;
  private deskEvents = new Map<number, (e: Event) => void>();
  /** Each request on its way: what its answer settles, and how it settles when none will come. */
  private waiting = new Map<
    number,
    { reply: (m: FromHost) => void; fail: (why: string) => void }
  >();
  private signInEvents: ((m: FromHost & { k: "signin" }) => void) | undefined;
  /** The appearances asked to be kept, oldest first: the network process answers them in that order. */
  private keeping: ((r: Res<null>) => void)[] = [];
  /** Why the network process stopped, once it has. */
  private stopped: string | undefined;

  constructor(private readonly line: Line<ToHost, FromHost>) {
    line.onMessage((m) => {
      if (m.k === "desk") this.deskEvents.get(m.desk)?.(m.ev);
      else if (m.k === "signin") this.signInEvents?.(m);
      else if (m.k === "appearance_kept") this.keeping.shift()?.(m.result);
      else if (m.k === "stopped") {
        // Nothing will answer any more: each keep on its way, and every later one, is not kept.
        this.stopped = m.why;
        for (const f of this.keeping.splice(0)) f({ ok: false, why: m.why });
        // Every request on its way (a star, a hand-over, a CA file staged or put in place) is answered: not done.
        for (const [req, w] of [...this.waiting]) {
          this.waiting.delete(req);
          w.fail(m.why);
        }
        // Every open desk says so in its status, as it does when a command cannot be sent.
        for (const f of [...this.deskEvents.values()]) f({ e: "status", line: NETWORK_STOPPED });
      } else if ("req" in m) {
        const w = this.waiting.get(m.req);
        this.waiting.delete(m.req);
        w?.reply(m);
      }
    });
  }

  /**
   * Send `msg` as request `req` and wait for its answer's `result` (of kind `k`); not done (why)
   * when it cannot be sent, when the network process has stopped, or when it stops meanwhile.
   */
  private request<R>(req: number, k: FromHost["k"], msg: ToHost): Promise<Res<R>> {
    if (this.stopped !== undefined) return Promise.resolve({ ok: false, why: this.stopped });
    return new Promise((r) => {
      this.waiting.set(req, {
        reply: (a) =>
          r(
            a.k === k && "result" in a
              ? (a.result as Res<R>)
              : { ok: false, why: `unexpected ${a.k}` },
          ),
        fail: (why) => r({ ok: false, why }),
      });
      try {
        this.line.send(msg);
      } catch (e) {
        this.waiting.delete(req);
        r({ ok: false, why: e instanceof Error ? e.message : String(e) });
      }
    });
  }

  gone(): string | undefined {
    return this.stopped;
  }

  /** A new request number. */
  private next(): number {
    this.reqs += 1;
    return this.reqs;
  }

  // The network process starts each desk for its current sign-in, which is `who`.
  desk(_who: Who): DeskPort {
    this.desks += 1;
    const n = this.desks;
    this.line.send({ k: "desk_start", desk: n });
    return {
      send: (cmd) => {
        // The network process is gone: nothing sent now would be answered, so the desk sees it as not sent.
        if (this.stopped !== undefined) throw new Error(this.stopped);
        this.line.send({ k: "desk", desk: n, cmd });
      },
      onEvent: (f) => this.deskEvents.set(n, f),
      stop: () => {
        this.deskEvents.delete(n);
        this.line.send({ k: "desk_stop", desk: n });
      },
    };
  }

  handOver(_who: Who): Promise<Res<null>> {
    const req = this.next();
    return this.request<null>(req, "handed", { k: "hand_over", req });
  }

  signIn(): SignInPort {
    return {
      send: (cmd) => this.line.send({ k: "signin", cmd }),
      onEvent: (f) => {
        this.signInEvents = (m) => f(m.ev);
      },
    };
  }

  async stageCa(path: string | undefined) {
    const req = this.next();
    const result = await this.request<Who>(
      req,
      "staged",
      path === undefined ? { k: "stage_ca", req } : { k: "stage_ca", req, path },
    );
    // Answered under the staged request's own number.
    const commit = () => this.request<Who>(req, "committed", { k: "commit", req });
    return { result, commit };
  }

  star(project: string, on: boolean): Promise<Res<string[]>> {
    const req = this.next();
    return this.request<string[]>(req, "starred", { k: "star", req, project, on });
  }

  keepAppearance(value: string): Promise<Res<null>> {
    if (this.stopped !== undefined) return Promise.resolve({ ok: false, why: this.stopped });
    return new Promise((r) => {
      // Queued before it is sent: an answer can come within the send.
      this.keeping.push(r);
      try {
        this.line.send({ k: "appearance", value });
      } catch (e) {
        // Not sent: no answer will come for it, so it leaves the queue.
        this.keeping.splice(this.keeping.indexOf(r), 1);
        r({ ok: false, why: e instanceof Error ? e.message : String(e) });
      }
    });
  }
}
