/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A browser's `/v1/work-stream` in tests (hitmeup-server
// tests/common/stream.rs).

import type { BrowserLogin, TestServer } from "./support.ts";
import type { Json } from "./team.ts";

/** Open the work stream of a browser login: the response. */
export const openFeed = (
  srv: TestServer,
  login: BrowserLogin,
  extra: Record<string, string> = {},
) =>
  srv.send("/v1/work-stream", {
    headers: { "Hmu-Version": "1", Cookie: login.cookie, "Hmu-CSRF": login.csrf, ...extra },
  });

/** Raw text of an SSE body, an event at a time: the next `\n\n`-ended event, or null after `ms`. */
export function events(r: Response) {
  const reader = (r.body as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  let buf = "";
  let pending: ReturnType<typeof reader.read> | null = null;
  return async (ms: number): Promise<string | null> => {
    const until = Date.now() + ms;
    for (;;) {
      const end = buf.indexOf("\n\n");
      if (end >= 0) {
        const ev = buf.slice(0, end + 2);
        buf = buf.slice(end + 2);
        if (ev.startsWith(":")) continue;
        return ev;
      }
      pending ??= reader.read();
      const left = until - Date.now();
      if (left <= 0) return null;
      const t = new Promise<"timeout">((done) => setTimeout(() => done("timeout"), left));
      const got = await Promise.race([pending, t]);
      if (got === "timeout") return null;
      pending = null;
      if (got.done) throw new Error("stream ended");
      buf += dec.decode(got.value);
    }
  };
}

/** The event name and data of one event's text. */
export function parse(ev: string): [string, Json] {
  const field = (p: string) =>
    ev
      .split("\n")
      .find((l) => l.startsWith(p))
      ?.slice(p.length) ?? "";
  return [field("event: "), JSON.parse(field("data: ") || "{}") as Json];
}

/** An open stream after its "ready" event. */
export async function open(srv: TestServer, account: string) {
  const r = await openFeed(srv, srv.browserLogin(account, "full"));
  const next = events(r);
  const first = await next(5000);
  if (first === null || parse(first)[0] !== "ready") throw new Error(`no ready: ${first}`);
  return {
    /** The next frame, or null after `ms`. */
    frame: async (ms: number) => {
      const ev = await next(ms);
      return ev === null ? null : parse(ev);
    },
    /** Read every frame that comes within `quiet` ms of the one before. */
    drain: async (quiet: number) => {
      while ((await next(quiet)) !== null) {
        // drop it
      }
    },
  };
}
