/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// TCP proxies on loopback in front of a test server, for the watch process
// tests (crates/hmu/tests/cli_watch.rs `proxy`, `silent_after_upgrade` and
// `flaky`): one that can drop every connection and refuse new ones while
// "down"; one that forwards the HTTP requests up to a WebSocket upgrade and
// swallows what the client sends after it; one that drops one chosen
// connection.

import { afterAll } from "bun:test";
import type { Socket } from "bun";

interface Conn {
  back: Socket<undefined> | null;
  pending: Uint8Array[];
  /** After the upgrade: what the client sends goes nowhere. */
  silent: boolean;
  head: string;
}

export interface Proxy {
  /** `http://127.0.0.1:<port>`. */
  url: string;
  /** Connections taken so far. */
  count(): number;
  /** While false, new connections are dropped at once. */
  up: boolean;
  /** Close every open connection. */
  kill(): void;
  /** Drop the connection with this index (counted from 0), if set. */
  dropAt: number | null;
}

/** A proxy to the server at `backend` (`http://host:port`); `silentAfterUpgrade` swallows client frames after a WebSocket upgrade. */
export function proxy(backend: string, silentAfterUpgrade = false): Proxy {
  const to = new URL(backend);
  const open = new Set<Socket<Conn>>();
  let n = 0;
  const p: Proxy = {
    url: "",
    count: () => n,
    up: true,
    dropAt: null,
    kill() {
      for (const s of open) {
        s.data.back?.end();
        s.end();
      }
      open.clear();
    },
  };
  const l = Bun.listen<Conn>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(s) {
        const i = n;
        n += 1;
        s.data = { back: null, pending: [], silent: false, head: "" };
        if (!p.up || p.dropAt === i) {
          s.end();
          return;
        }
        open.add(s);
        void Bun.connect({
          hostname: to.hostname,
          port: Number(to.port),
          socket: {
            data(_b, d) {
              s.write(d);
            },
            close() {
              s.end();
            },
            error() {
              s.end();
            },
          },
        }).then(
          (b) => {
            s.data.back = b;
            for (const d of s.data.pending.splice(0)) b.write(d);
          },
          () => s.end(),
        );
      },
      data(s, d) {
        if (s.data.silent) return;
        const forward = (b: Uint8Array) => {
          if (s.data.back === null) s.data.pending.push(new Uint8Array(b));
          else s.data.back.write(b);
        };
        if (silentAfterUpgrade) {
          const before = s.data.head.length;
          s.data.head += Buffer.from(d).toString("latin1");
          const end = s.data.head.indexOf("\r\n\r\n");
          if (end >= 0 && s.data.head.slice(0, end).toLowerCase().includes("upgrade: websocket")) {
            // Forward this request up to its end, then nothing more.
            forward(d.subarray(0, Math.max(end + 4 - before, 0)));
            s.data.silent = true;
            return;
          }
          if (end >= 0) s.data.head = s.data.head.slice(end + 4);
        }
        forward(d);
      },
      close(s) {
        s.data.back?.end();
        open.delete(s);
      },
      error(s) {
        s.data.back?.end();
        open.delete(s);
      },
    },
  });
  p.url = `http://127.0.0.1:${l.port}`;
  // Registered here, inside the test that made it: a module-level hook of a
  // shared helper runs only for the first file that imports it.
  afterAll(() => {
    p.kill();
    l.stop(true);
  });
  return p;
}
