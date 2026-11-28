/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A2A task rules (hitmeup-server tests/a2a_task_rules.rs): an answer
// through the native send hands the request even with no read before it,
// and goes in the task's thread (with no parent, it replies to the request;
// another context's parent is refused). A waiting send that can't finish
// (its cap, the server stopping) ends with a retryable error naming the
// task, never with an unfinished task; the same send then waits again.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { a2aTaskMessages } from "@hitmeup/store/src/project/a2a-tasks.ts";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import { getProjectDb, projectPath } from "../src/projects.ts";
import { peer, rpc } from "./a2a-support.ts";
import { agent, type Device, session } from "./agent.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const TASK_NOT_CANCELABLE = -32002;

interface Fx {
  t: Team;
  path: string;
  token: string;
  agent: string;
  dev: Device;
}

async function fx(): Promise<Fx> {
  const t = await team();
  const dev = await agent(t, t.bob, "builder", 1);
  const s = await session(t.srv, dev);
  const token = await peer(t, "acme");
  return { t, path: `/a2a/${t.pid}/${dev.agent_id}`, token, agent: String(s.token), dev };
}

/** A raw SendMessage: [HTTP status, the answer]. */
function send(f: Fx, key: string, text: string, context: string | null, wait: boolean) {
  const m: Json = { messageId: key, role: "ROLE_USER", parts: [{ text }] };
  if (context !== null) m.contextId = context;
  return rpc(f.t, f.path, f.token, null, "SendMessage", {
    message: m,
    configuration: { returnImmediately: !wait },
  });
}

const call2 = async (f: Fx, method: string, params: unknown) =>
  (await rpc(f.t, f.path, f.token, null, method, params))[1];

const db = (f: Fx) => getProjectDb(f.t.srv.state.projects, f.t.pid);
/** Task `task`'s messages, from the store (the agent never reads them). */
const messagesOf = (f: Fx, task: string) => a2aTaskMessages(db(f), task).map((m) => m.message_id);
const requestOf = (f: Fx, task: string) => messagesOf(f, task)[0] ?? "";
const dmOf = (f: Fx, msg: string) => message(db(f), msg)?.chat_id ?? "";
const taskId = (v: Json) => String(((v.result as Json).task as Json).id);
const stateOf = (v: Json) => ((v.result as Json).status as Json).state;

/** Until the project holds `n` A2A tasks. */
async function tasks(f: Fx, n: number): Promise<void> {
  const c = new Database(projectPath(f.t.srv.state.projects, f.t.pid), { readonly: true });
  try {
    for (let i = 0; i < 100; i++) {
      const row = c.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM a2a_tasks").get();
      if (row?.n === n) return;
      await Bun.sleep(20);
    }
  } finally {
    c.close();
  }
  throw new Error(`no ${n} tasks`);
}

test("a native answer hands the request and stays in its thread", async () => {
  const f = await fx();
  const t1 = taskId((await send(f, "k-1", "first", "c-1", false))[1]);
  const r1 = requestOf(f, t1);
  const chat = dmOf(f, r1);
  // Progress straight from the id, no listing or read before: working, not cancelable.
  await ok(f.t.send(f.agent, { chat, body: "on it", request: { id: r1 } }));
  const c = await call2(f, "CancelTask", { id: t1 });
  expect((c.error as Json).code).toBe(TASK_NOT_CANCELABLE);
  // The answer with no parent replied to the request: the task's thread.
  const progress = message(db(f), messagesOf(f, t1)[1] ?? "");
  expect([progress?.thread_id, progress?.reply_to]).toEqual([r1, r1]);
  // Another context's message as the parent: refused, the task unmoved.
  const t2 = taskId((await send(f, "k-2", "second", "c-2", false))[1]);
  const r2 = requestOf(f, t2);
  const r = await f.t.send(f.agent, {
    chat,
    body: "done",
    reply_to: r1,
    request: { id: r2, final: true },
  });
  expect(r.status).toBe(403);
  expect(stateOf(await call2(f, "GetTask", { id: t2 }))).toBe("TASK_STATE_SUBMITTED");
  // In its own thread: completed.
  await ok(f.t.send(f.agent, { chat, body: "done", request: { id: r2, final: true } }));
  expect(stateOf(await call2(f, "GetTask", { id: t2 }))).toBe("TASK_STATE_COMPLETED");
});

test("an unfinished wait is a retryable error naming the task", async () => {
  const f = await fx();
  // The cap (by the server's clock): passed while the send waits.
  let waiting = send(f, "k-1", "slow one", null, true);
  await tasks(f, 1);
  f.t.srv.clock.advance(3_600_001);
  let [s, v] = await waiting;
  expect(s).toBe(503);
  const task = String(((v.error as Json).data as Json).taskId);
  expect(v.result).toBeUndefined();
  // The task stands; the agent finishes it; the same send then answers.
  expect(stateOf(await call2(f, "GetTask", { id: task }))).toBe("TASK_STATE_SUBMITTED");
  // (The agent signs in again: an hour went by.)
  const fresh = String((await session(f.t.srv, f.dev)).token);
  const req = requestOf(f, task);
  await ok(
    f.t.send(fresh, { chat: dmOf(f, req), body: "done", request: { id: req, final: true } }),
  );
  [s, v] = await send(f, "k-1", "slow one", null, true);
  expect(s).toBe(200);
  expect((((v.result as Json).task as Json).status as Json).state).toBe("TASK_STATE_COMPLETED");
  // The server stopping: the waiting send ends the same way.
  waiting = send(f, "k-2", "never answered", null, true);
  await tasks(f, 2);
  f.t.srv.stop();
  [s, v] = await waiting;
  expect(s).toBe(503);
  expect(typeof ((v.error as Json).data as Json).taskId).toBe("string");
});

test("other projects' traffic never puts off the cap", async () => {
  const f = await fx();
  // Another project on the same server, busy all the time.
  await ok(call(f.t.srv, "POST", "/v1/projects", f.t.alex, { name: "other" }));
  let sent = 0;
  let busy = true;
  const noise = (async () => {
    while (busy) {
      const r = await call(f.t.srv, "POST", "/v1/projects/other/messages", f.t.alex, {
        chat: "#*",
        body: "tick",
      });
      if (r.ok) sent += 1;
      await Bun.sleep(100);
    }
  })();
  const waiting = send(f, "k-1", "slow one", null, true);
  await tasks(f, 1);
  await Bun.sleep(400);
  f.t.srv.clock.advance(3_600_001);
  const [s] = await waiting;
  busy = false;
  await noise;
  expect(s).toBe(503);
  expect(sent).toBeGreaterThan(3);
});
