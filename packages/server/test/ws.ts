/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A WebSocket client for `/v1/stream` (hitmeup-server tests/common/ws.rs),
// against the test server listening on a real port.

import { afterAll } from "bun:test";
import { websocket } from "../src/stream-socket.ts";
import type { TestServer } from "./support.ts";

type Json = Record<string, unknown>;

/** An open stream: its socket and the frames not read yet. */
export interface Ws {
  socket: WebSocket;
  frames: Json[];
  waiters: ((f: Json | null) => void)[];
  closed: boolean;
}

const listening = new WeakMap<TestServer, string>();

/** The base URL of `srv` on a real port (started the first time). */
export function listen(srv: TestServer): string {
  const found = listening.get(srv);
  if (found !== undefined) return found;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: srv.app.fetch, websocket });
  const url = `127.0.0.1:${server.port}`;
  listening.set(srv, url);
  // Stopped when the test that started it ends; the hook is registered here,
  // as a module-level hook of a shared helper runs only for the first file.
  // A later test of the same server then listens anew.
  afterAll(() => {
    listening.delete(srv);
    server.stop(true);
  });
  srv.onStop(() => server.stop(true));
  return url;
}

/** Credentials for the upgrade: a bearer token, or a browser session. */
export type Auth = { bearer: string } | { cookie: string; csrf: string };

/** Open `/v1/stream` (optionally resuming at `cursor`); a refused upgrade gives its status. */
export function open(srv: TestServer, auth: Auth, cursor?: string): Promise<Ws | number> {
  const q = cursor === undefined ? "" : `?cursor=${cursor}`;
  const headers: Record<string, string> = { "Hmu-Version": "1" };
  if ("bearer" in auth) headers.authorization = `Bearer ${auth.bearer}`;
  else Object.assign(headers, { cookie: auth.cookie, "hmu-csrf": auth.csrf });
  const socket = new WebSocket(`ws://${listen(srv)}/v1/stream${q}`, {
    headers,
  } as unknown as string[]);
  const ws: Ws = { socket, frames: [], waiters: [], closed: false };
  return new Promise((resolve) => {
    socket.onopen = () => resolve(ws);
    socket.onmessage = (e) => {
      const f = JSON.parse(String(e.data)) as Json;
      const w = ws.waiters.shift();
      if (w !== undefined) w(f);
      else ws.frames.push(f);
    };
    socket.onclose = () => {
      ws.closed = true;
      for (const w of ws.waiters.splice(0)) w(null);
    };
    socket.onerror = () => {
      if (socket.readyState !== WebSocket.OPEN) resolve(401);
    };
  });
}

/** `open` with a bearer token; fails when the upgrade is refused. */
export async function connect(srv: TestServer, token: string, cursor?: string): Promise<Ws> {
  const ws = await open(srv, { bearer: token }, cursor);
  if (typeof ws === "number") throw new Error(`the upgrade was refused (${ws})`);
  return ws;
}

/** The next frame within `ms`; null when the socket closed first, or nothing came. */
export function next(ws: Ws, ms = 3000): Promise<Json | null> {
  const f = ws.frames.shift();
  if (f !== undefined) return Promise.resolve(f);
  if (ws.closed) return Promise.resolve(null);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      ws.waiters.splice(ws.waiters.indexOf(done), 1);
      resolve(null);
    }, ms);
    const done = (x: Json | null) => {
      clearTimeout(t);
      resolve(x);
    };
    ws.waiters.push(done);
  });
}

/** The next frame (fails after 3 s), heartbeats skipped. */
export async function recv(ws: Ws): Promise<Json> {
  for (;;) {
    const f = await next(ws);
    if (f === null) throw new Error("no frame within 3 s");
    if (f.type !== "heartbeat") return f;
  }
}

/** No frame for 300 ms. */
export async function silent(ws: Ws): Promise<void> {
  const f = await next(ws, 300);
  if (f !== null) throw new Error(`expected no frame, got ${JSON.stringify(f)}`);
}

/** The socket ends without any other frame. */
export async function closed(ws: Ws): Promise<void> {
  const f = await next(ws);
  if (f !== null) throw new Error(`unexpected frame after close: ${JSON.stringify(f)}`);
  if (!ws.closed) throw new Error("the socket did not close");
}

/** Send a control frame and return the answer. */
export function control(ws: Ws, frame: unknown): Promise<Json> {
  ws.socket.send(JSON.stringify(frame));
  return recv(ws);
}

/** `{"subscribe": items}` and its answer. */
export const subscribe = (ws: Ws, items: unknown) => control(ws, { subscribe: items });
