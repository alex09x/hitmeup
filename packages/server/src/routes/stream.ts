/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `GET /v1/stream?cursor=…` (hitmeup-server routes/stream.rs): the
// WebSocket upgrade. The caller and the cursor are checked here, before the
// upgrade; the socket's loop is in stream-socket.ts.

import type { Context } from "hono";
import { actor } from "../actor.ts";
import { invalid } from "../errors.ts";
import { type Cursor, decode } from "../messaging/stream.ts";
import type { AppState } from "../state.ts";
import type { StreamData } from "../stream-socket.ts";

/** Upgrade to the event stream. */
export function stream(c: Context, st: AppState): Response {
  const who = actor(c.req.raw.headers, st);
  const q = c.req.query("cursor");
  const cursor: Cursor = q === undefined ? {} : decode(q);
  // Bun gives its server to `fetch` as the second argument: Hono's `env`.
  const server = c.env as
    | { upgrade?: (r: Request, o: { data: StreamData }) => boolean }
    | undefined;
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket" || server?.upgrade === undefined) {
    throw invalid("Connect with a WebSocket upgrade.");
  }
  if (!server.upgrade(c.req.raw, { data: { st, who, cursor } }))
    throw invalid("Connect with a WebSocket upgrade.");
  // Bun answers the upgrade itself; this response is never sent.
  return new Response(null);
}
