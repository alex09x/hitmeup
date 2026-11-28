/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A scripted server for the outbox (crates/hitmeup-desktop-core/tests/
// common/script.rs): answers from a queue (then accepts everything as
// `M-<body>`), every call recorded, and a clock that each request may move
// forward (a slow answer).

import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientError } from "@hitmeup/client";
import { Outbox } from "../src/outbox.ts";
import type { Sender } from "../src/outbox-types.ts";

/** A reply: a body, or an error to throw. */
type Reply = { ok: unknown } | { err: unknown };

export class Script implements Sender {
  readonly #replies: Reply[] = [];
  readonly #seen: [string, string, string][] = [];
  /** How long each request takes (ms). */
  takes = 0;

  constructor(public time: number) {}

  static at(now: number): Script {
    return new Script(now);
  }

  /** Answer the next request with `r`. */
  reply(r: Reply): this {
    this.#replies.push(r);
    return this;
  }

  /** The time now. */
  now(): number {
    return this.time;
  }

  /** Move the time to `t`. */
  set(t: number): void {
    this.time = t;
  }

  /** A clock for `flush`. */
  clock(): () => number {
    return () => this.time;
  }

  /** (project, body, key) of every call. */
  seen(): [string, string, string][] {
    return [...this.#seen];
  }

  bodies(): string[] {
    return this.#seen.map((c) => c[1]);
  }

  async post(project: string, request: unknown, key: string): Promise<unknown> {
    const b = (request as { body?: unknown }).body;
    const body = typeof b === "string" ? b : "";
    this.#seen.push([project, body, key]);
    this.time += this.takes;
    const r = this.#replies.shift() ?? { ok: { message: { id: `M-${body}` } } };
    if ("err" in r) throw r.err;
    return r.ok;
  }
}

/** A server error `code`. */
export function refused(code: string, retryable: boolean, after: number | null = null) {
  return ClientError.fromServer({
    code,
    message: `${code} happened`,
    hint: null,
    retryable,
    refetch: false,
    retry_after_s: after,
    docs: null,
    status: retryable ? 503 : 404,
  });
}

/** The connection failed (the answer, if any, is lost). */
export const lost = () => ClientError.transport("connection reset");

/** A project id (the outbox takes ids only). */
export const SHOP = "01JD0000000000000000000001";
/** Another project's id. */
export const OTHER = "01JD0000000000000000000002";

export const msg = (chat: string, body: string) => ({ chat, body });

/** A fresh folder, removed after the test that made it. */
export function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "hmu-desktop-"));
  afterAll(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** The outbox of device D1 (alex) in `dir`, closed after the test that opened it. */
export function open(dir: string, device = "D1", me = "alex"): Outbox {
  const o = Outbox.open(dir, device, me);
  afterAll(() => {
    try {
      o.close();
    } catch {
      // Closed already.
    }
  });
  return o;
}
