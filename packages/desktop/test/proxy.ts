/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A TCP proxy in front of the test server (crates/hitmeup-desktop
// tests/common/proxy.rs): down (a connection is closed at once), up, every
// open connection dropped, and requests matched by their first line delayed,
// failed (the connection closed), answered by the proxy instead, or counted.

import type { Socket, TCPSocketListener } from "bun";

type Rule = { part: string; delayMs: number; fail: number };

type Pair = {
  client: Socket<Conn>;
  server?: Socket<Peer>;
  queue: Uint8Array[];
  busy: Promise<void>;
};
type Conn = { pair?: Pair };
type Peer = { pair: Pair };

/** The request line a chunk starts with, if it starts one. */
function requestLine(chunk: Uint8Array): string | undefined {
  const text = new TextDecoder().decode(chunk.subarray(0, Math.min(chunk.length, 512)));
  if (!["GET ", "POST ", "PUT ", "DELETE ", "PATCH "].some((m) => text.startsWith(m)))
    return undefined;
  return text.split("\r\n")[0];
}

export class TestProxy {
  readonly url: string;
  private up = true;
  private rules: Rule[] = [];
  private answers: [string, string][] = [];
  private seen: string[] = [];
  private pairs = new Set<Pair>();
  private readonly listener: TCPSocketListener<Conn>;

  /** A proxy to `target` (`http://host:port`), up. */
  constructor(target: string) {
    const [host, port] = target.replace(/^http:\/\//, "").split(":");
    const self = this;
    this.listener = Bun.listen<Conn>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        async open(client) {
          if (!self.up) return void client.end();
          const pair: Pair = { client, queue: [], busy: Promise.resolve() };
          client.data = { pair };
          self.pairs.add(pair);
          try {
            pair.server = await Bun.connect<Peer>({
              hostname: host ?? "127.0.0.1",
              port: Number(port),
              data: { pair },
              socket: {
                data(s, chunk) {
                  s.data.pair.client.write(chunk);
                },
                close(s) {
                  s.data.pair.client.end();
                },
                error(s) {
                  s.data.pair.client.end();
                },
              },
            });
            for (const c of pair.queue.splice(0)) pair.server.write(c);
          } catch {
            client.end();
          }
        },
        data(client, chunk) {
          const pair = client.data?.pair;
          if (pair === undefined) return;
          const bytes = new Uint8Array(chunk);
          pair.busy = pair.busy.then(() => self.forward(pair, bytes));
        },
        close(client) {
          const pair = client.data?.pair;
          if (pair === undefined) return;
          pair.server?.end();
          self.pairs.delete(pair);
        },
      },
    });
    this.url = `http://127.0.0.1:${this.listener.port}`;
  }

  private async forward(pair: Pair, chunk: Uint8Array): Promise<void> {
    const line = requestLine(chunk);
    if (line !== undefined) {
      this.seen.push(line);
      const answer = this.answers.find(([p]) => line.includes(p))?.[1];
      if (answer !== undefined) {
        pair.client.write(answer);
        pair.client.end();
        return;
      }
      let delay = 0;
      for (const r of this.rules) {
        if (!line.includes(r.part)) continue;
        if (r.fail > 0) {
          r.fail -= 1;
          pair.client.end();
          return;
        }
        delay = Math.max(delay, r.delayMs);
      }
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    }
    if (pair.server === undefined) pair.queue.push(chunk);
    else pair.server.write(chunk);
  }

  /** Down: every connection is dropped, new ones closed at once. */
  down(): void {
    this.up = false;
    this.dropAll();
  }

  bringUp(): void {
    this.up = true;
  }

  /** Drop every open connection. */
  dropAll(): void {
    for (const p of this.pairs) {
      p.client.end();
      p.server?.end();
    }
    this.pairs.clear();
  }

  /** Requests whose line has `part` wait `ms` first. */
  delay(part: string, ms: number): void {
    this.rules.push({ part, delayMs: ms, fail: 0 });
  }

  /** The next `n` requests whose line has `part` fail (closed). */
  fail(part: string, n: number): void {
    this.rules.push({ part, delayMs: 0, fail: n });
  }

  /** Requests whose line has `part` get server error `code` with HTTP `status`, retryable, asking to wait `afterS`. */
  refuse(part: string, status: number, code: string, afterS: number): void {
    const body = JSON.stringify({
      error: { code, message: "busy", retryable: true, retry_after_s: afterS },
    });
    const answer = `HTTP/1.1 ${status} Busy\r\ncontent-type: application/json\r\nretry-after: ${afterS}\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`;
    this.answers.push([part, answer]);
  }

  /** Refuse nothing any more. */
  allow(): void {
    this.answers = [];
  }

  /** The request lines seen, in the order they came. */
  lines(): string[] {
    return [...this.seen];
  }

  /** How many requests had `part` in their line. */
  count(part: string): number {
    return this.seen.filter((l) => l.includes(part)).length;
  }

  stop(): void {
    this.dropAll();
    this.listener.stop(true);
  }
}
