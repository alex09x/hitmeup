/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A forwarder to the test server that keeps every request a client sends
// through it, so a test can tell what was sent (and what was not: an end).

import type { Socket } from "bun";

/** A forwarder to `server` that keeps every request a client sends: [method, path, body]. */
export function sniffer(server: string) {
  const [host, port] = server
    .replace(/^http:\/\//, "")
    .replace(/\/$/, "")
    .split(":");
  const sent: Buffer[] = [];
  type Side = {
    up?: Socket<unknown>;
    queued: Uint8Array[];
    i: number;
    held?: boolean;
    refused?: boolean;
    /** Where the request being cut starts in what the connection sent. */
    cutAt?: number;
  };
  // Whether the request that starts at `at` of `b` has come in whole (its head and its body).
  const whole = (b: Buffer, at: number) => {
    const end = b.indexOf("\r\n\r\n", at);
    if (end < 0) return false;
    const head = b.subarray(at, end).toString("latin1").split("\r\n");
    const len = Number(
      head.find((l) => l.toLowerCase().startsWith("content-length:"))?.split(":")[1] ?? 0,
    );
    return b.length >= end + 4 + len;
  };
  // Requests whose first line has this in it are answered with a 503 here and never reach the server.
  let refusing: string | undefined;
  // Requests whose first line has this in it get no answer: their connection is closed (no server).
  let cutting: string | undefined;
  // Requests whose first line has a key of this in it are answered here with its JSON body.
  const answering = new Map<string, unknown>();
  // A request held back (and what follows it on its connection) until `release`.
  const gate: { path: string | undefined; needle?: string; conns: Socket<Side>[] } = {
    path: undefined,
    conns: [],
  };
  // The first line of each request as it came in, with its time (the requests by connection lose the order).
  const arrived: { at: number; line: string }[] = [];
  const flush = (c: Socket<Side>) => {
    if (c.data.up === undefined || c.data.held === true) return;
    for (const b of c.data.queued.splice(0)) c.data.up.write(b);
  };
  const listener = Bun.listen<Side>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(c) {
        c.data = { queued: [], i: sent.push(Buffer.alloc(0)) - 1 };
        Bun.connect({
          hostname: host ?? "127.0.0.1",
          port: Number(port),
          socket: {
            open(up) {
              c.data.up = up;
              flush(c);
            },
            data(_, b) {
              c.write(b);
            },
            close() {
              c.end();
            },
            error() {
              c.end();
            },
          },
        }).catch(() => c.end());
      },
      data(c, b) {
        const i = c.data.i;
        const had = sent[i]?.length ?? 0;
        const all = Buffer.concat([sent[i] ?? Buffer.alloc(0), Buffer.from(b)]);
        sent[i] = all;
        const line = Buffer.from(b).toString("latin1").split("\r\n")[0] ?? "";
        if (/^[A-Z]+ \S+ HTTP\/1\.[01]$/.test(line)) arrived.push({ at: Date.now(), line });
        // A request being cut is kept whole (its body too), then its connection closes unanswered.
        if (c.data.cutAt !== undefined) {
          if (whole(all, c.data.cutAt)) c.end();
          return;
        }
        if (c.data.refused === true) return;
        const first = Buffer.from(b).toString("latin1").split("\r\n")[0] ?? "";
        if (cutting !== undefined && first.includes(cutting)) {
          c.data.refused = true;
          c.data.cutAt = had;
          if (whole(all, had)) c.end();
          return;
        }
        if (refusing !== undefined && first.includes(refusing)) {
          const body = JSON.stringify({ error: { code: "unavailable", message: "refused" } });
          c.data.refused = true;
          c.write(
            `HTTP/1.1 503 Service Unavailable\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`,
          );
          c.end();
          return;
        }
        const own = [...answering].find(([path]) => first.includes(path));
        if (own !== undefined) {
          const body = Buffer.from(JSON.stringify(own[1]));
          c.data.refused = true;
          c.write(
            `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`,
          );
          c.end();
          return;
        }
        if (
          gate.path !== undefined &&
          c.data.held !== true &&
          first.includes(gate.path) &&
          (gate.needle === undefined || Buffer.from(b).toString("latin1").includes(gate.needle))
        ) {
          gate.path = undefined;
          c.data.held = true;
          gate.conns.push(c);
        }
        c.data.queued.push(new Uint8Array(b));
        flush(c);
      },
      close(c) {
        c.data.up?.end();
      },
    },
  });
  const requests = (): [string, string, string][] => {
    const out: [string, string, string][] = [];
    for (const conn of sent) {
      let rest = conn;
      for (;;) {
        const end = rest.indexOf("\r\n\r\n");
        if (end < 0) break;
        const head = rest.subarray(0, end).toString("latin1").split("\r\n");
        const [method, path] = (head[0] ?? "").split(" ");
        const len = Number(
          head.find((l) => l.toLowerCase().startsWith("content-length:"))?.split(":")[1] ?? 0,
        );
        out.push([method ?? "", path ?? "", rest.subarray(end + 4, end + 4 + len).toString()]);
        rest = rest.subarray(end + 4 + len);
      }
    }
    return out;
  };
  return {
    url: `http://127.0.0.1:${listener.port}`,
    requests,
    /** The first lines (`METHOD path HTTP/1.1`) of the requests that came in at or after `at` (ms since the epoch). */
    since: (at: number) => arrived.filter((a) => a.at >= at).map((a) => a.line),
    /** Hold back the next request whose first line has `path` in it (and, when given, whose first bytes have `needle`). */
    hold: (path: string, needle?: string) => {
      gate.path = path;
      if (needle === undefined) delete gate.needle;
      else gate.needle = needle;
    },
    /** Answer every request whose first line has `path` in it with a 503 (undefined: let them through). */
    refuse: (path: string | undefined) => {
      refusing = path;
    },
    /** Answer every request whose first line has `path` in it with `body` (JSON) here, never reaching the server. */
    answer: (path: string, body: unknown) => {
      answering.set(path, body);
    },
    /** Close every request whose first line has `path` in it unanswered, as a server that cannot be reached (undefined: let them through). */
    cut: (path: string | undefined) => {
      cutting = path;
    },
    /** Whether a request is held back now. */
    holding: () => gate.conns.length > 0,
    /** Let the held requests through. */
    release: () => {
      for (const c of gate.conns.splice(0)) {
        c.data.held = false;
        flush(c);
      }
    },
    stop: () => listener.stop(true),
  };
}
