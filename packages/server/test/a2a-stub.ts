/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A scripted remote A2A agent on loopback, for the outbound tests
// (hitmeup-server tests/common/a2a_stub.rs): its card at `/card.json`,
// JSON-RPC at `/rpc` answering each method from a queue of replies (the last
// one repeats), every request recorded; and files at `/f/{name}` (each fetch
// counted, optionally held at a gate). Also the outbound tests' common steps
// against it. The worker runs only when a test runs a round (`until`).

import { afterAll } from "bun:test";
import type { Limits } from "@hitmeup/proto";
import type { OutEntry } from "@hitmeup/store/src/project/a2a-outbox.ts";
import { a2aOut } from "@hitmeup/store/src/project/a2a-outbox-state.ts";
import { runOnce } from "../src/a2a/outbound.ts";
import { newEgress } from "../src/egress.ts";
import { getProjectDb } from "../src/projects.ts";
import { testServer } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

/** A short pause between checks. */
export const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A gate: `wait` holds until `open` gives permits. */
export interface Gate {
  wait(): Promise<void>;
  open(n: number): void;
}

export function gate(): Gate {
  let permits = 0;
  const waiters: (() => void)[] = [];
  return {
    wait() {
      if (permits > 0) {
        permits -= 1;
        return Promise.resolve();
      }
      return new Promise((w) => waiters.push(w));
    },
    open(n) {
      for (let i = 0; i < n; i++) {
        const w = waiters.shift();
        if (w === undefined) permits += 1;
        else w();
      }
    },
  };
}

/** One scripted answer. */
export type Reply =
  | { result: unknown }
  | { error: number }
  | { status: number; retryAfter?: string }
  | { raw: unknown }
  | { big: number }
  | { gated: Gate; reply: Reply };

export interface Script {
  base: string;
  replies: Map<string, Reply[]>;
  /** Every call: [method, params]. */
  seen: [string, unknown][];
  /** Every file fetch: [name, bearer], recorded when it arrives. */
  files: [string, string | null][];
  /** When set, each file fetch waits at it before it is answered. */
  fileGate: Gate | null;
  push(method: string, r: Reply): void;
}

async function answer(id: unknown, r: Reply): Promise<Response> {
  if ("result" in r) return Response.json({ jsonrpc: "2.0", id, result: r.result });
  if ("error" in r)
    return Response.json({ jsonrpc: "2.0", id, error: { code: r.error, message: "no" } });
  if ("status" in r) {
    const headers: Record<string, string> =
      r.retryAfter === undefined ? {} : { "retry-after": r.retryAfter };
    return new Response(null, { status: r.status, headers });
  }
  if ("raw" in r) return Response.json(r.raw);
  if ("big" in r) {
    const chunk = new Uint8Array(64 * 1024).fill(32);
    let left = Math.ceil(r.big / chunk.length);
    const stream = new ReadableStream({
      pull(c) {
        if (left === 0) return c.close();
        left -= 1;
        c.enqueue(chunk);
      },
    });
    return new Response(stream);
  }
  await r.gated.wait();
  return answer(id, r.reply);
}

/** Start the stub: its script (with its base URL). */
export function start(): Script {
  const s: Script = {
    base: "",
    replies: new Map(),
    seen: [],
    files: [],
    fileGate: null,
    push(method, r) {
      const q = this.replies.get(method) ?? [];
      q.push(r);
      this.replies.set(method, q);
    },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/card.json") {
        return Response.json({
          name: "stub",
          description: "a scripted agent",
          version: "1",
          supportedInterfaces: [
            { url: `${s.base}/rpc`, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
          ],
          capabilities: {},
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }
      if (path === "/rpc") {
        const v = (await req.json()) as Json;
        const method = String(v.method ?? "");
        s.seen.push([method, v.params]);
        const q = s.replies.get(method) ?? [];
        const r = q.length > 1 ? q.shift() : q[0];
        return r === undefined ? new Response(null, { status: 404 }) : answer(v.id, r);
      }
      if (path.startsWith("/f/")) {
        const name = decodeURIComponent(path.slice(3));
        s.files.push([name, req.headers.get("authorization")]);
        if (s.fileGate !== null) await s.fileGate.wait();
        return new Response(`content of ${name}`);
      }
      return new Response(null, { status: 404 });
    },
  });
  // Registered here, inside the test that made it (it runs when that test
  // ends): a module-level hook of a shared helper runs only for the first
  // file that imports it.
  afterAll(() => server.stop(true));
  s.base = `http://127.0.0.1:${server.port}`;
  return s;
}

/** A task answer: `id` in `ctx`, `state`, the agent's `messages` [messageId, text], `artifacts` [artifactId, text]. */
export function task(
  id: string,
  ctx: string,
  state: string,
  messages: [string, string][],
  artifacts: [string, string][] = [],
): Json {
  return {
    id,
    contextId: ctx,
    status: { state },
    history: messages.map(([m, t]) => ({
      messageId: m,
      role: "ROLE_AGENT",
      taskId: id,
      contextId: ctx,
      parts: [{ text: t }],
    })),
    artifacts: artifacts.map(([a, t]) => ({ artifactId: a, parts: [{ text: t }] })),
  };
}

/** A team (its egress open to loopback) whose alex registered a fresh stub as remote `stub`. */
export async function setup(limits: Partial<Limits> = {}): Promise<[Team, Script]> {
  const srv = testServer();
  srv.state.msgLimits = { ...srv.state.msgLimits, ...limits };
  srv.state.egress = newEgress(["127.0.0.0/8"]);
  const t = await team(srv);
  const stub = start();
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/a2a-remotes", t.alex, {
      name: "stub",
      url: `${stub.base}/card.json`,
    }),
  );
  return [t, stub];
}

/** alex asks the stub `text`: the request's message id. */
export const ask = async (t: Team, text: string) =>
  String(((await t.sent(t.alex, { chat: "dm:@stub", body: text })).message as Json).id);

/** Until `cond` holds: a worker round, then the server's clock moving `step` ms, each time. */
export async function until(
  t: Team,
  step: number,
  what: string,
  cond: () => boolean | Promise<boolean>,
) {
  for (let i = 0; i < 300; i++) {
    await runOnce(t.srv.state);
    if (await cond()) return;
    t.srv.clock.advance(step);
    await pause(5);
  }
  throw new Error(`never: ${what}`);
}

/** The params of every `method` call the stub saw. */
export const calls = (s: Script, method: string) =>
  s.seen.filter(([m]) => m === method).map(([, p]) => p as Json);

/** alex's items from the stub. */
export const answers = async (t: Team, from = "stub") =>
  (await t.inbox(t.alex, "?all=true")).filter(
    (i) => ((i.message as Json).from as Json).name === from,
  );

/** The bodies of alex's items from the stub. */
export const bodies = async (t: Team) =>
  (await answers(t)).map((i) => String((i.message as Json).body ?? ""));

/** Outbox entry `id`. */
export function entry(t: Team, id: string): OutEntry {
  const e = a2aOut(getProjectDb(t.srv.state.projects, t.pid), id);
  if (e === null) throw new Error(`no outbox entry ${id}`);
  return e;
}

/** Revoke remote `stub` over the API. */
export async function revoke(t: Team): Promise<void> {
  const r = await call(t.srv, "DELETE", "/v1/projects/shop/a2a-remotes/stub", t.alex);
  if (!r.ok) throw new Error(`revoke: ${r.status}`);
}
