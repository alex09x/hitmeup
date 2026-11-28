/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The gateway's rules (hitmeup-server tests/a2a_gateway_rules.rs): one
// messageId namespace per peer, kept as long as the task; the send
// configuration (history bound, no push, any output modes, and by default the
// send waits for its task to finish); JSON-RPC 2.0 envelopes only; a
// credential check that fails by a fault is a server error, by a refusal a
// 401 (also when the issuer loses the right after issuing); peer ids in any
// case.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { a2aTaskMessages } from "@hitmeup/store/src/project/a2a-tasks.ts";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import { getProjectDb, projectPath } from "../src/projects.ts";
import { agent, session } from "./agent.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const E = {
  INVALID_REQUEST: -32600,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  PUSH_NOTIFICATION_NOT_SUPPORTED: -32003,
};

interface Fx {
  t: Team;
  /** [agent id, session token]. */
  builder: [string, string];
  helper: [string, string];
  token: string;
  peerId: string;
}

/** builder and helper (bob's), both exposed to acme. */
async function fx(): Promise<Fx> {
  const t = await team();
  const agents: [string, string][] = [];
  for (const [name, seed] of [
    ["builder", 1],
    ["helper", 2],
  ] as const) {
    const d = await agent(t, t.bob, name, seed);
    agents.push([d.agent_id, String((await session(t.srv, d)).token)]);
  }
  const v = await ok(call(t.srv, "POST", "/v1/projects/shop/a2a-peers", t.alex, { name: "acme" }));
  const peerId = String(v.id);
  // Exposed by the peer's id, lowercased (ids in any case).
  for (const name of ["builder", "helper"]) {
    const r = await call(
      t.srv,
      "PUT",
      `/v1/projects/shop/agents/${name}/a2a/${peerId.toLowerCase()}`,
      t.bob,
    );
    expect(r.status).toBe(204);
  }
  const [builder, helper] = agents as [[string, string], [string, string]];
  return { t, builder, helper, token: String(v.token), peerId };
}

/** A raw POST to `agent`'s endpoint: [status, the answer]. */
async function post(f: Fx, agent: string, body: unknown): Promise<[number, Json]> {
  const r = await f.t.srv.send(`/a2a/${f.t.pid}/${agent}`, {
    method: "POST",
    headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return [r.status, (await r.json().catch(() => null)) as Json];
}

const rpc = async (f: Fx, agent: string, method: string, params: unknown) =>
  (await post(f, agent, { jsonrpc: "2.0", id: 1, method, params }))[1];

const ask = (key: string, text: string, configuration: Json = { returnImmediately: true }) => ({
  message: { messageId: key, role: "ROLE_USER", parts: [{ text }] },
  configuration,
});

const task = (v: Json) => ((v.result as Json | undefined)?.task ?? {}) as Json;
const code = (v: Json) => (v.error as Json | undefined)?.code;
const raw = (f: Fx) => new Database(projectPath(f.t.srv.state.projects, f.t.pid));

test("a messageId is the peer's once and lasts as long as its task", async () => {
  const f = await fx();
  const [b, h] = [f.builder[0], f.helper[0]];
  const id = task(await rpc(f, b, "SendMessage", ask("k-1", "build"))).id;
  // The same id at another exposed agent: refused, nothing sent there.
  expect(code(await rpc(f, h, "SendMessage", ask("k-1", "build")))).toBe(E.INVALID_PARAMS);
  expect(await f.t.inbox(f.helper[1], "")).toEqual([]);
  // Past the in-transaction record's lifetime the task's key still answers.
  f.t.srv.clock.advance(31 * 86_400_000);
  expect(task(await rpc(f, b, "SendMessage", ask("k-1", "build"))).id).toBe(id);
  expect(code(await rpc(f, b, "SendMessage", ask("k-1", "build it all")))).toBe(E.INVALID_PARAMS);
  const c = raw(f);
  expect(c.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM a2a_tasks").get()?.n).toBe(1);
  c.close();
});

test("the send configuration is honored or refused before anything is written", async () => {
  const f = await fx();
  const b = f.builder[0];
  // historyLength 0: no history, new or replayed.
  for (let i = 0; i < 2; i++) {
    const v = await rpc(
      f,
      b,
      "SendMessage",
      ask("k-1", "hi", { returnImmediately: true, historyLength: 0 }),
    );
    expect((task(v).history ?? []) as Json[]).toEqual([]);
  }
  const neg = await rpc(
    f,
    b,
    "SendMessage",
    ask("k-2", "hi", { returnImmediately: true, historyLength: -1 }),
  );
  expect(code(neg)).toBe(E.INVALID_PARAMS);
  // Push: not served. Only file answers accepted: taken (a preference).
  const push = {
    returnImmediately: true,
    taskPushNotificationConfig: { url: "https://example.com/hook" },
  };
  expect(code(await rpc(f, b, "SendMessage", ask("k-3", "hi", push)))).toBe(
    E.PUSH_NOTIFICATION_NOT_SUPPORTED,
  );
  const png = await rpc(
    f,
    b,
    "SendMessage",
    ask("k-4", "hi", { returnImmediately: true, acceptedOutputModes: ["image/png"] }),
  );
  expect(typeof task(png).id).toBe("string");
  expect((await f.t.inbox(f.builder[1], "")).length).toBe(2);
  // By default the send waits until the task finishes.
  let finished = false;
  const waiting = post(f, b, {
    jsonrpc: "2.0",
    id: 9,
    method: "SendMessage",
    params: { message: { messageId: "k-5", role: "ROLE_USER", parts: [{ text: "wait for me" }] } },
  }).then((r) => {
    finished = true;
    return r[1];
  });
  let req = "";
  for (let i = 0; i < 100 && req === ""; i++) {
    const items = await f.t.inbox(f.builder[1], "");
    const it = items.find((x) => (x.message as Json).body === "wait for me");
    if (it !== undefined) req = String((it.message as Json).id);
    else await Bun.sleep(20);
  }
  expect(finished).toBe(false);
  const m = await ok(f.t.get(f.builder[1], `/v1/projects/shop/messages/${req}`));
  await ok(
    f.t.send(f.builder[1], {
      chat: (m.chat as Json).id,
      body: "done",
      request: { id: req, final: true },
    }),
  );
  const status = task(await waiting).status as Json;
  expect(status.state).toBe("TASK_STATE_COMPLETED");
  expect(((status.message as Json).parts as Json[])[0]?.text).toBe("done");
});

test("only JSON-RPC 2.0 requests do anything", async () => {
  const f = await fx();
  const b = f.builder[0];
  const send = ask("k-1", "hi");
  const bad = [
    {},
    [{ jsonrpc: "2.0", id: 1, method: "SendMessage", params: send }],
    { jsonrpc: "1.0", id: 1, method: "SendMessage", params: send },
    { id: 1, method: "SendMessage", params: send },
    { jsonrpc: "2.0", method: "SendMessage", params: send },
    { jsonrpc: "2.0", id: 1, method: 7, params: send },
    { jsonrpc: "2.0", id: { x: 1 }, method: "SendMessage", params: send },
    { jsonrpc: "2.0", id: 1, method: "SendMessage", params: "x" },
  ];
  for (const [i, body] of bad.entries()) {
    const [s, v] = await post(f, b, body);
    expect([i, s, code(v)]).toEqual([i, 200, E.INVALID_REQUEST]);
  }
  expect(await f.t.inbox(f.builder[1], "")).toEqual([]);
  const [, v] = await post(f, b, { jsonrpc: "2.0", id: "a", method: "SendMessage", params: send });
  expect(v.id).toBe("a");
  expect(typeof task(v).id).toBe("string");
});

test("a fault is a server error and a lost right a refusal", async () => {
  const f = await fx();
  const b = f.builder[0];
  expect(typeof task(await rpc(f, b, "SendMessage", ask("k-1", "hi"))).id).toBe("string");
  // The issuer (alex) no longer an owner or admin: the replay is refused.
  const c = raw(f);
  const body = { jsonrpc: "2.0", id: 1, method: "SendMessage", params: ask("k-1", "hi") };
  c.query("UPDATE principals SET role='member' WHERE name='alex'").run();
  let [s, v] = await post(f, b, body);
  expect([s, code(v)]).toEqual([401, E.INVALID_REQUEST]);
  c.query("UPDATE principals SET role='owner' WHERE name='alex'").run();
  expect((await post(f, b, body))[0]).toBe(200);
  // The credential table unreadable: a server error, not a refusal.
  c.exec("ALTER TABLE a2a_credentials RENAME TO gone");
  [s, v] = await post(f, b, body);
  expect([s, code(v)]).toEqual([500, E.INTERNAL_ERROR]);
  expect(JSON.stringify(v)).not.toContain("gone");
  c.exec("ALTER TABLE gone RENAME TO a2a_credentials");
  c.close();
  // A peer id in any case at the admin routes.
  const lower = f.peerId.toLowerCase();
  expect(
    (await call(f.t.srv, "DELETE", `/v1/projects/shop/agents/helper/a2a/${lower}`, f.t.bob)).status,
  ).toBe(204);
  expect(
    (await call(f.t.srv, "DELETE", `/v1/projects/shop/a2a-peers/${lower}`, f.t.alex)).status,
  ).toBe(204);
  expect((await post(f, b, body))[0]).toBe(401);
});

test("the hops a request carries count here", async () => {
  const f = await fx();
  const b = f.builder[0];
  const withHops = (key: string, hops: unknown) => ({
    message: {
      messageId: key,
      role: "ROLE_USER",
      parts: [{ text: "hop" }],
      metadata: { "hitmeup.hops": hops },
    },
    configuration: { returnImmediately: true },
  });
  const id = String(task(await rpc(f, b, "SendMessage", withHops("k-1", 3))).id);
  const db = getProjectDb(f.t.srv.state.projects, f.t.pid);
  const request = a2aTaskMessages(db, id)[0]?.message_id ?? "";
  expect(message(db, request)?.hops).toBe(4);
  for (const bad of [8, -1, "x", 1.5]) {
    expect([bad, code(await rpc(f, b, "SendMessage", withHops("k-2", bad)))]).toEqual([
      bad,
      E.INVALID_PARAMS,
    ]);
  }
});
