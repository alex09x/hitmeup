/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A2A file rules (hitmeup-server tests/a2a_file_rules.rs): a canceled
// request's files are as hidden as its text (no attachment listed, no blob
// read through it); a file read hands the request (no cancel after it);
// inline files of ordinary size pass the endpoint, more than the inline total
// is refused with what to do; and URL fetches share a bounded room for
// buffers, a request finding none told to retry.

import { afterEach, expect, test } from "bun:test";
import { a2aTaskMessages } from "@hitmeup/store/src/project/a2a-tasks.ts";
import { attachments } from "@hitmeup/store/src/project/message-reads.ts";
import { INLINE_MAX } from "../src/a2a/parts.ts";
import { newEgress } from "../src/egress.ts";
import { getProjectDb } from "../src/projects.ts";
import { peer, rpc } from "./a2a-support.ts";
import { agent, session } from "./agent.ts";
import { type Json, ok, type Team, team } from "./team.ts";

const INVALID = -32602;
const TASK_NOT_CANCELABLE = -32002;
const b64 = (s: string) => Buffer.from(s).toString("base64");

const servers: { stop: () => void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop();
});

interface Fx {
  t: Team;
  path: string;
  token: string;
  agent: string;
}

async function fx(attachmentBytes?: number): Promise<Fx> {
  const t = await team();
  if (attachmentBytes !== undefined)
    t.srv.state.msgLimits = { ...t.srv.state.msgLimits, attachmentBytes };
  t.srv.state.egress = newEgress(["127.0.0.0/8"]);
  const dev = await agent(t, t.bob, "builder", 1);
  const s = await session(t.srv, dev);
  const token = await peer(t, "acme");
  return { t, path: `/a2a/${t.pid}/${dev.agent_id}`, token, agent: String(s.token) };
}

const send = (f: Fx, key: string, parts: unknown) =>
  rpc(f.t, f.path, f.token, null, "SendMessage", {
    message: { messageId: key, role: "ROLE_USER", parts },
    configuration: { returnImmediately: true },
  });

const rpc2 = async (f: Fx, method: string, params: unknown) =>
  (await rpc(f.t, f.path, f.token, null, method, params))[1];

const taskId = (v: Json) => String(((v.result as Json).task as Json).id);

/** Task `task`'s request and its first file's hash, from the store. */
function requestOf(f: Fx, task: string): [string, string] {
  const db = getProjectDb(f.t.srv.state.projects, f.t.pid);
  const id = a2aTaskMessages(db, task)[0]?.message_id ?? "";
  return [id, attachments(db, id)[0]?.sha256 ?? ""];
}

test("a canceled request's files are hidden and a file read hands it", async () => {
  const f = await fx();
  const [, v] = await send(f, "k-1", [{ raw: b64("secret plan"), filename: "plan.txt" }]);
  const t1 = taskId(v);
  const [r1, sha] = requestOf(f, t1);
  const c = await rpc2(f, "CancelTask", { id: t1 });
  expect(((c.result as Json).status as Json).state).toBe("TASK_STATE_CANCELED");
  // The agent: no text, no file listed, no bytes through it.
  const m = await ok(f.t.get(f.agent, `/v1/projects/shop/messages/${r1}`));
  expect([m.body, m.attachments]).toEqual([null, []]);
  expect((await f.t.get(f.agent, `/v1/projects/shop/blobs/${sha}`)).status).toBe(404);
  // Another request with another file: its bytes read first hand it.
  const [, v2] = await send(f, "k-2", [{ raw: b64("other plan"), filename: "plan2.txt" }]);
  const t2 = taskId(v2);
  const [, sha2] = requestOf(f, t2);
  expect(await (await f.t.get(f.agent, `/v1/projects/shop/blobs/${sha2}`)).text()).toBe(
    "other plan",
  );
  expect(((await rpc2(f, "CancelTask", { id: t2 })).error as Json).code).toBe(TASK_NOT_CANCELABLE);
});

test("inline files of ordinary size pass and too much is refused with what to do", async () => {
  const f = await fx();
  const big = Buffer.alloc(100 * 1024, "x").toString("base64");
  const [s, v] = await send(f, "k-1", [{ raw: big, filename: "big.bin" }]);
  expect(s).toBe(200);
  expect(typeof taskId(v)).toBe("string");
  const over = Buffer.alloc(INLINE_MAX + 1, "y").toString("base64");
  const [, e] = await send(f, "k-2", [{ raw: over, filename: "huge.bin" }]);
  const err = e.error as Json;
  expect(err.code).toBe(INVALID);
  expect(String(err.message)).toContain("by URL");
});

test("URL fetches share a bounded room", async () => {
  // Room for four files of 1000 bytes at once.
  const f = await fx(1000);
  // A file server that holds every answer until released.
  let inside = 0;
  let most = 0;
  let release = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const s = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      inside += 1;
      most = Math.max(most, inside);
      await gate;
      inside -= 1;
      return new Response("small file");
    },
  });
  servers.push({ stop: () => s.stop(true) });
  const file = `http://127.0.0.1:${s.port}/f.txt`;
  const calls = Array.from({ length: 6 }, (_, i) => send(f, `k-${i}`, [{ url: file }]));
  // Four fetch at once; two find no room and are told to retry.
  for (let i = 0; i < 100 && inside < 4; i++) await Bun.sleep(20);
  await Bun.sleep(100);
  release();
  let busy = 0;
  for (const [st, v] of await Promise.all(calls)) {
    if (st === 503) {
      busy += 1;
      expect(String((v.error as Json).message)).toContain("retry");
    } else {
      expect([st, typeof taskId(v)]).toEqual([200, "string"]);
    }
  }
  expect([most, busy]).toEqual([4, 2]);
});
