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
import type { Cmd, Event, Res, Who } from "../protocol.ts";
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
  /** Keep the appearance chosen for the next start: done, or why not. */
  keepAppearance(value: string): Promise<Res<null>>;
}

/** The real network sides, over `line`. */
export class HostStarter implements Starter {
  private desks = 0;
  private reqs = 0;
  private deskEvents = new Map<number, (e: Event) => void>();
  private waiting = new Map<number, (m: FromHost) => void>();
  private signInEvents: ((m: FromHost & { k: "signin" }) => void) | undefined;
  /** Who waits for each appearance asked to be kept, in order. */
  private kept: ((r: Res<null>) => void)[] = [];

  constructor(private readonly line: Line<ToHost, FromHost>) {
    line.onMessage((m) => {
      if (m.k === "desk") this.deskEvents.get(m.desk)?.(m.ev);
      else if (m.k === "signin") this.signInEvents?.(m);
      else if (m.k === "appearance_kept") this.kept.shift()?.(m.result);
      else if ("req" in m) {
        const f = this.waiting.get(m.req);
        this.waiting.delete(m.req);
        f?.(m);
      }
    });
  }

  private ask<T extends FromHost>(m: (req: number) => ToHost): Promise<T> {
    this.reqs += 1;
    const req = this.reqs;
    return new Promise((r) => {
      this.waiting.set(req, (a) => r(a as T));
      this.line.send(m(req));
    });
  }

  // The network process starts each desk for its current sign-in, which is `who`.
  desk(_who: Who): DeskPort {
    this.desks += 1;
    const n = this.desks;
    this.line.send({ k: "desk_start", desk: n });
    return {
      send: (cmd) => this.line.send({ k: "desk", desk: n, cmd }),
      onEvent: (f) => this.deskEvents.set(n, f),
      stop: () => {
        this.deskEvents.delete(n);
        this.line.send({ k: "desk_stop", desk: n });
      },
    };
  }

  async handOver(_who: Who): Promise<Res<null>> {
    return (await this.ask<FromHost & { k: "handed" }>((req) => ({ k: "hand_over", req }))).result;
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
    const m = await this.ask<FromHost & { k: "staged" }>((req) =>
      path === undefined ? { k: "stage_ca", req } : { k: "stage_ca", req, path },
    );
    // Answered under the staged request's own number.
    const commit = () =>
      new Promise<Res<Who>>((r) => {
        this.waiting.set(m.req, (a) => r((a as FromHost & { k: "committed" }).result));
        this.line.send({ k: "commit", req: m.req });
      });
    return { result: m.result, commit };
  }

  async star(project: string, on: boolean): Promise<Res<string[]>> {
    return (await this.ask<FromHost & { k: "starred" }>((req) => ({ k: "star", req, project, on })))
      .result;
  }

  keepAppearance(value: string): Promise<Res<null>> {
    // The network process answers these in the order asked.
    return new Promise((r) => {
      this.kept.push(r);
      this.line.send({ k: "appearance", value });
    });
  }
}
