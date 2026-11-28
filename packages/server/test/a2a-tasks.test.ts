/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A2A tasks over the gateway (hitmeup-server tests/a2a_tasks.rs): our agent
// answers `final`, GetTask shows it completed with the answer; progress makes
// it working; CancelTask cancels only a request the agent was not handed (an
// inbox listing, a read or a take hands it), races included; a replay after
// the credential is revoked is refused, and a replay after the request
// expired shows it without it.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { a2aTaskMessages } from "@hitmeup/store/src/project/a2a-tasks.ts";
import { getProjectDb, projectPath } from "../src/projects.ts";
import { codeOf, now, peer, rpc, taskOf, userMessage } from "./a2a-support.ts";
import { agent, session } from "./agent.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const E = { TASK_NOT_FOUND: -32001, TASK_NOT_CANCELABLE: -32002, UNSUPPORTED_OPERATION: -32004 };

interface Fx {
  t: Team;
  agent: string;
  path: string;
  token: string;
}

async function fx(): Promise<Fx> {
  const t = await team();
  const dev = await agent(t, t.bob, "builder", 1);
  const s = await session(t.srv, dev);
  const token = await peer(t, "acme");
  return { t, agent: String(s.token), path: `/a2a/${t.pid}/${dev.agent_id}`, token };
}

const call2 = async (f: Fx, method: string, params: unknown) =>
  (await rpc(f.t, f.path, f.token, null, method, params))[1];

/** A new task with `text`: the task and our request message id. */
async function ask(f: Fx, body: string): Promise<[Json, string]> {
  const task = taskOf(await call2(f, "SendMessage", now(userMessage([body]))));
  const ours =
    a2aTaskMessages(getProjectDb(f.t.srv.state.projects, f.t.pid), String(task.id))[0]
      ?.message_id ?? "";
  return [task, ours];
}

const get = async (f: Fx, id: unknown, historyLength?: number) =>
  (await call2(f, "GetTask", { id, ...(historyLength === undefined ? {} : { historyLength }) }))
    .result as Json;

const cancel = (f: Fx, id: unknown) => call2(f, "CancelTask", { id });

/** The agent's answer to request `id` in its DM. */
async function answer(f: Fx, id: string, body: string, request: Json): Promise<Response> {
  const m = await ok(f.t.get(f.agent, `/v1/projects/shop/messages/${id}`));
  return f.t.send(f.agent, { chat: (m.chat as Json).id, body, reply_to: id, request });
}

const state = (task: Json) => (task.status as Json).state;
const texts = (task: Json) =>
  ((task.history ?? []) as Json[]).map((m) => [m.role, ((m.parts as Json[])[0] ?? {}).text]);

test("the agent answers final and the peer sees it completed", async () => {
  const f = await fx();
  const [t, ours] = await ask(f, "which branch is green?");
  // The agent sees it (handed): no cancel any more.
  const inbox = await f.t.inbox(f.agent, "");
  const m0 = inbox[0]?.message as Json;
  expect([m0.body, (m0.from as Json).kind]).toEqual(["which branch is green?", "a2a"]);
  expect(codeOf(await cancel(f, t.id))).toBe(E.TASK_NOT_CANCELABLE);
  // Progress, then the final answer.
  await ok(answer(f, ours, "looking", { id: ours }));
  expect(state(await get(f, t.id))).toBe("TASK_STATE_WORKING");
  await ok(answer(f, ours, "main is green", { id: ours, final: true }));
  const done = await get(f, t.id);
  expect(state(done)).toBe("TASK_STATE_COMPLETED");
  expect((((done.status as Json).message as Json).parts as Json[])[0]?.text).toBe("main is green");
  expect(texts(done)).toEqual([
    ["ROLE_USER", "which branch is green?"],
    ["ROLE_AGENT", "looking"],
    ["ROLE_AGENT", "main is green"],
  ]);
  expect(((await get(f, t.id, 1)).history as Json[]).length).toBe(1);
  // One final only; a finished task takes no answer and no request.
  expect((await answer(f, ours, "again", { id: ours, final: true })).status).toBe(403);
  expect(codeOf(await call2(f, "SendMessage", now(userMessage(["more"], { taskId: t.id }))))).toBe(
    E.UNSUPPORTED_OPERATION,
  );
  // A failed task.
  const [t2, ours2] = await ask(f, "deploy?");
  await ok(answer(f, ours2, "no access", { id: ours2, final: true, state: "failed" }));
  expect(state(await get(f, t2.id))).toBe("TASK_STATE_FAILED");
  // Bad answers: a state without final, a strange state, no such request.
  const [, ours3] = await ask(f, "x");
  for (const bad of [
    { id: ours3, state: "failed" },
    { id: ours3, final: true, state: "done" },
  ]) {
    expect((await answer(f, ours3, "x", bad)).status).toBe(400);
  }
  expect((await answer(f, ours3, "x", { id: "01J00000000000000000000000" })).status).toBe(404);
  // Another agent can't answer it, nor the owner.
  const other = await agent(f.t, f.t.bob, "helper", 2);
  const os = String((await session(f.t.srv, other)).token);
  const chat = (((await f.t.inbox(f.agent, ""))[0]?.message as Json).chat as Json).id;
  const r = await f.t.send(os, { chat, body: "mine", request: { id: ours3 } });
  expect([404, 403]).toContain(r.status);
  // Another peer sees none of it.
  expect(codeOf(await call2(f, "GetTask", { id: "nope" }))).toBe(E.TASK_NOT_FOUND);
});

test("a request not handed yet is canceled and never shown", async () => {
  const f = await fx();
  const [t, ours] = await ask(f, "build it");
  expect(state((await cancel(f, t.id)).result as Json)).toBe("TASK_STATE_CANCELED");
  expect(state((await cancel(f, t.id)).result as Json)).toBe("TASK_STATE_CANCELED");
  // The agent: retired from the inbox, no body anywhere, no take.
  const inbox = await f.t.inbox(f.agent, "");
  expect([inbox[0]?.retired, (inbox[0]?.message as Json).body]).toEqual(["task_canceled", null]);
  expect((await ok(f.t.get(f.agent, `/v1/projects/shop/messages/${ours}`))).body).toBeNull();
  expect(
    (await call(f.t.srv, "POST", `/v1/projects/shop/deliveries/${ours}/read`, f.agent)).status,
  ).toBe(404);
  // A final after the cancel: refused.
  expect((await answer(f, ours, "done", { id: ours, final: true })).status).toBe(403);
  // A read (no listing) hands it too.
  const [t2, ours2] = await ask(f, "again");
  await ok(call(f.t.srv, "POST", `/v1/projects/shop/deliveries/${ours2}/read`, f.agent));
  expect(codeOf(await cancel(f, t2.id))).toBe(E.TASK_NOT_CANCELABLE);
});

test("a listing and a cancel race and the first commit wins", async () => {
  const f = await fx();
  for (let i = 0; i < 12; i++) {
    const [t] = await ask(f, `job ${i}`);
    const [listed, canceled] = await Promise.all([f.t.inbox(f.agent, ""), cancel(f, t.id)]);
    const item = listed.find((d) => (d.message as Json).body === `job ${i}`);
    if (canceled.result !== undefined) {
      // Canceled first: the listing showed no body of it.
      expect([i, state(canceled.result as Json), item]).toEqual([
        i,
        "TASK_STATE_CANCELED",
        undefined,
      ]);
    } else {
      // Listed first: shown, and not cancelable.
      expect([i, codeOf(canceled), item !== undefined]).toEqual([i, E.TASK_NOT_CANCELABLE, true]);
    }
  }
});

test("a replay follows the credential and the retention now", async () => {
  const f = await fx();
  const m = userMessage(["short-lived"]);
  const t = taskOf(await call2(f, "SendMessage", now(m)));
  // The request expires: a replay shows the task without it.
  const ours =
    a2aTaskMessages(getProjectDb(f.t.srv.state.projects, f.t.pid), String(t.id))[0]?.message_id ??
    "";
  const c = new Database(projectPath(f.t.srv.state.projects, f.t.pid));
  c.query("UPDATE messages SET expires_at=1 WHERE id=?1").run(ours);
  c.close();
  const again = taskOf(await call2(f, "SendMessage", now(m)));
  expect([again.id, again.history]).toEqual([t.id, []]);
  expect((await get(f, t.id)).history).toEqual([]);
  // The peer revoked: the same replay is refused.
  await ok(call(f.t.srv, "DELETE", "/v1/projects/shop/a2a-peers/acme", f.t.alex));
  const [s] = await rpc(f.t, f.path, f.token, null, "SendMessage", { message: m });
  expect(s).toBe(401);
});
