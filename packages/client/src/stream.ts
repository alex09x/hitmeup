/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The event stream, `GET /v1/stream` over a WebSocket
// (crates/hitmeup-client/src/stream.rs). TLS uses the system roots plus the
// client's extra CA; plain `ws://` only where the client allows plain HTTP
// (loopback).

import { rootCertificates } from "node:tls";
import type { Client } from "./client.ts";
import { ClientError, Envelope } from "./error.ts";
import { segment } from "./types.ts";

type Waiter = { resolve: (v: unknown) => void; reject: (e: ClientError) => void };

/** An open event stream: frames in the order they came, then undefined once closed. */
export class EventStream {
  readonly #ws: WebSocket;
  readonly #frames: unknown[] = [];
  readonly #waiters: Waiter[] = [];
  #ended: ClientError | "closed" | undefined;

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener("message", (m) => {
      if (typeof m.data !== "string") return;
      try {
        this.#push(JSON.parse(m.data));
      } catch (e) {
        this.#end(ClientError.protocol((e as Error).message));
      }
    });
    ws.addEventListener("close", () => this.#end("closed"));
    ws.addEventListener("error", () => this.#end(ClientError.transport("the stream failed")));
  }

  /**
   * Open the stream, resuming after `cursor` when given; give up after
   * `limitMs` (connect, TLS and the upgrade together), so a peer that accepts
   * and then stalls cannot hang the caller.
   */
  static async open(c: Client, cursor?: string, limitMs = 30_000): Promise<EventStream> {
    const q = cursor === undefined ? "" : `?cursor=${segment(cursor)}`;
    const url = `${c.server.replace(/^http/, "ws")}/v1/stream${q}`;
    const headers: Record<string, string> = { "Hmu-Version": "1", "User-Agent": c.clientName };
    if (c.token !== undefined) headers.Authorization = `Bearer ${c.token}`;
    const options: { headers: Record<string, string>; tls?: { ca: string[] } } = { headers };
    if (c.ca) options.tls = { ca: [...rootCertificates, new TextDecoder().decode(c.ca.pem)] };
    // Bun's WebSocket takes headers and TLS options as its second argument.
    const ws = new WebSocket(url, options as unknown as string[]);
    const outcome = await new Promise<"open" | "late" | "refused">((resolve) => {
      const done = (o: "open" | "late" | "refused") => {
        clearTimeout(timer);
        resolve(o);
      };
      const timer = setTimeout(() => done("late"), limitMs);
      ws.addEventListener("open", () => done("open"), { once: true });
      ws.addEventListener("error", () => done("refused"), { once: true });
      ws.addEventListener("close", () => done("refused"), { once: true });
    });
    if (outcome === "open") return new EventStream(ws);
    ws.close();
    if (outcome === "late") {
      throw ClientError.transport(`the stream didn't open within ${limitMs} ms`);
    }
    throw await refusal(c, `/v1/stream${q}`);
  }

  #push(frame: unknown) {
    const w = this.#waiters.shift();
    if (w) w.resolve(frame);
    else this.#frames.push(frame);
  }

  #end(why: ClientError | "closed") {
    if (this.#ended) return;
    this.#ended = why;
    for (const w of this.#waiters.splice(0)) {
      if (why === "closed") w.resolve(undefined);
      else w.reject(why);
    }
  }

  /** Send a control frame (`{"subscribe": [...]}` or `{"unsubscribe": ...}`). */
  send(frame: unknown): void {
    if (this.#ended) throw ClientError.transport("the stream closed");
    this.#ws.send(JSON.stringify(frame));
  }

  /** Subscribe and return the server's answer (`subscribed` or `error`). */
  async subscribe(items: string[]): Promise<unknown> {
    this.send({ subscribe: items });
    const answer = await this.next();
    if (answer === undefined) throw ClientError.transport("the stream closed");
    return answer;
  }

  /** The next frame, or undefined once the server closed the stream. */
  next(): Promise<unknown> {
    if (this.#frames.length > 0) return Promise.resolve(this.#frames.shift());
    if (this.#ended === "closed") return Promise.resolve(undefined);
    if (this.#ended) return Promise.reject(this.#ended);
    return new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }));
  }

  /**
   * The next frame, but silence longer than `idleMs` (the server sends a
   * heartbeat every 15 s) is a dead connection: a transport error, so the
   * caller reconnects.
   */
  async nextWithin(idleMs: number): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const silence = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(ClientError.transport(`nothing from the server for ${idleMs} ms`)),
        idleMs,
      );
    });
    try {
      return await Promise.race([this.next(), silence]);
    } finally {
      clearTimeout(timer);
    }
  }

  close(): void {
    this.#ws.close();
  }
}

/** What the server says to a stream request that only lacks the WebSocket upgrade. */
const UPGRADE_ONLY = "Connect with a WebSocket upgrade";

/**
 * Why the upgrade was refused. A WebSocket does not show the refusal's body,
 * so the same request is made once more as a plain GET to read the server's
 * error, such as an unknown token.
 */
async function refusal(c: Client, path: string): Promise<ClientError> {
  let r: Response;
  try {
    r = await c.request("GET", path);
  } catch (e) {
    return e instanceof ClientError ? e : ClientError.transport(String(e));
  }
  const env = Envelope.safeParse(await r.json().catch(() => undefined));
  // The server checks the credential and the cursor before it asks for the
  // upgrade: when only the upgrade is missing, it would have taken this
  // request, so the upgrade failed on the way (a dropped connection).
  if (env.success && r.status === 400 && env.data.error.message.startsWith(UPGRADE_ONLY)) {
    return ClientError.transport("the stream failed before it opened");
  }
  if (env.success) return ClientError.fromServer({ ...env.data.error, status: r.status });
  return ClientError.protocol(`HTTP ${r.status} on the stream upgrade`);
}
