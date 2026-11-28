/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A fake `opencode serve` for the bridge process tests
// (crates/hmu/tests/harness/opencode.rs): it records every request; a GET
// of the session lists the notices stored so far; a POST answers per the
// knobs.

import { afterAll } from "bun:test";

/** How the fake behaves: the status and body a POST gets, whether a POST stores its notice first, whether reading the session fails, the notices in the session. */
export interface Knobs {
  status: number;
  answer: string;
  store: boolean;
  getFails: boolean;
  stored: string[];
}

export const knobs = (over: Partial<Knobs> = {}): Knobs => ({
  status: 200,
  answer: "{}",
  store: false,
  getFails: false,
  stored: [],
  ...over,
});

/** Start the fake: its URL and every request's [request line, body]. */
export function fakeOpencode(k: Knobs): [string, [string, string][]] {
  const seen: [string, string][] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const body = await req.text();
      seen.push([`${req.method} ${u.pathname}${u.search} HTTP/1.1`, body]);
      let code: number;
      let answer: string;
      if (req.method === "GET") {
        if (k.getFails) [code, answer] = [500, "{}"];
        else {
          const msgs = k.stored.map((t) => ({
            info: { role: "user" },
            parts: [{ type: "text", text: t }],
          }));
          [code, answer] = [200, JSON.stringify(msgs)];
        }
      } else {
        if (k.store) {
          try {
            const t = (JSON.parse(body) as { parts?: { text?: unknown }[] }).parts?.[0]?.text;
            if (typeof t === "string") k.stored.push(t);
          } catch {}
        }
        [code, answer] = [k.status, k.answer];
      }
      return new Response(answer, {
        status: code,
        headers: { "content-type": "application/json", location: "http://evil.example/" },
      });
    },
  });
  // Registered here, inside the test that made it: a module-level hook of a
  // shared helper runs only for the first file that imports it.
  afterAll(() => server.stop(true));
  return [`http://127.0.0.1:${server.port}`, seen];
}

/** OpenCode's answer for session ses_abc, with `error` on the assistant message when given. */
export function opencodeAnswer(error: unknown = null): string {
  const info: Record<string, unknown> = { id: "msg_1", sessionID: "ses_abc", role: "assistant" };
  if (error !== null) info.error = error;
  return JSON.stringify({ info, parts: [] });
}
