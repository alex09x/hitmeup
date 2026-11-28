/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The A2A gateway (hitmeup-server tests/a2a_gateway.rs): a peer's
// SendMessage reaches the exposed agent's inbox as a DM from the peer, with a
// task; a messageId replays its task and is refused for another message; a
// task and a context are this peer's with this agent; the card and every call
// need a live credential for this very agent; a foreign protocol version, a
// method not served and non-text content are refused with the standard codes.

import { expect, test } from "bun:test";
import { BODY_CHARS } from "@hitmeup/proto";
import { codeOf, now, peer, rpc, taskOf, text, userMessage } from "./a2a-support.ts";
import { agent, session } from "./agent.ts";
import { type Json, team } from "./team.ts";

const E = {
  TASK_NOT_FOUND: -32001,
  UNSUPPORTED_OPERATION: -32004,
  CONTENT_TYPE_NOT_SUPPORTED: -32005,
  VERSION_NOT_SUPPORTED: -32009,
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
};

test("a peer reaches the agent through the gateway", async () => {
  const t = await team();
  const dev = await agent(t, t.bob, "builder", 1);
  const agentToken = String((await session(t.srv, dev)).token);
  const token = await peer(t, "acme");
  const path = `/a2a/${t.pid}/${dev.agent_id}`;
  const send = async (params: unknown) =>
    (await rpc(t, path, token, null, "SendMessage", params))[1];

  // The card: the endpoint, text, bearer auth.
  const cardPath = `${path}/.well-known/agent-card.json`;
  const card = (await (
    await t.srv.send(cardPath, { headers: { authorization: `Bearer ${token}` } })
  ).json()) as Json;
  expect(card.name).toBe("builder");
  expect(String(((card.supportedInterfaces as Json[])[0] ?? {}).url).endsWith(path)).toBe(true);
  expect(card.defaultInputModes).toEqual(["text/plain", "*/*"]);
  expect("bearer" in (card.securitySchemes as Json)).toBe(true);
  expect((await t.srv.send(cardPath)).status).toBe(401);

  // A new task, in a new context.
  const m = userMessage(["which branch is green?"], { contextId: "ctx-1" });
  const t1 = taskOf(await send(now(m)));
  expect([t1.contextId, (t1.status as Json).state]).toEqual(["ctx-1", "TASK_STATE_SUBMITTED"]);
  const h = t1.history as Json[];
  expect([h.length, ((h[0]?.parts as Json[])[0] ?? {}).text, h[0]?.messageId]).toEqual([
    1,
    "which branch is green?",
    m.messageId,
  ]);

  // The agent has it: a DM from the peer that wakes it.
  const inbox = await t.inbox(agentToken, "");
  expect(inbox.length).toBe(1);
  const first = inbox[0]?.message as Json;
  expect([first.body, inbox[0]?.attention]).toEqual(["which branch is green?", "wake"]);
  const root = String(first.id);

  // The same messageId again: the same task, nothing sent twice.
  expect(taskOf(await send(now(m))).id).toBe(t1.id);
  expect((await t.inbox(agentToken, "")).length).toBe(1);
  // The same messageId for another message: refused.
  expect(codeOf(await send(now({ ...m, parts: [{ text: "something else" }] })))).toBe(
    E.INVALID_PARAMS,
  );

  // A follow-up in the task: the same thread, a reply to the request.
  const t1b = taskOf(await send(now(userMessage(["and main?"], { taskId: t1.id }))));
  expect([t1b.id, t1b.contextId, (t1b.history as Json[]).length]).toEqual([t1.id, "ctx-1", 2]);
  // A new task in the same context: the same thread.
  const t2 = taskOf(await send(now(userMessage(["one more"], { contextId: "ctx-1" }))));
  expect(t2.id).not.toBe(t1.id);
  let items = await t.inbox(agentToken, "");
  expect(items.length).toBe(3);
  for (const i of items) expect((i.message as Json).thread).toBe(root);
  const follow = items.find((i) => (i.message as Json).body === "and main?");
  expect((follow?.message as Json).reply_to).toBe(root);

  // Another peer: its own context of the same id, and no access to ours.
  const beta = await peer(t, "beta");
  const theirs = async (params: unknown) =>
    (await rpc(t, path, beta, null, "SendMessage", params))[1];
  const tb = taskOf(await theirs(now(userMessage(["hello"], { contextId: "ctx-1" }))));
  items = await t.inbox(agentToken, "");
  const hello = items.find((i) => (i.message as Json).body === "hello")?.message as Json;
  expect(hello.thread).not.toBe(root);
  expect(hello.chat).not.toEqual(first.chat);
  expect(codeOf(await theirs(now(userMessage(["mine now"], { taskId: t1.id }))))).toBe(
    E.TASK_NOT_FOUND,
  );
  // Our own task in another context: refused.
  expect(codeOf(await send(now(userMessage(["x"], { taskId: tb.id, contextId: "ctx-1" }))))).toBe(
    E.TASK_NOT_FOUND,
  );
  expect(codeOf(await send(now(userMessage(["x"], { taskId: t1.id, contextId: "ctx-2" }))))).toBe(
    E.INVALID_PARAMS,
  );
});

test("the gateway refuses what it does not serve", async () => {
  const t = await team();
  const dev = await agent(t, t.bob, "builder", 1);
  const helper = (await agent(t, t.bob, "helper", 2)).agent_id;
  const token = await peer(t, "acme");
  const path = `/a2a/${t.pid}/${dev.agent_id}`;
  const okParams = text("k-1", "hi");
  // Credentials: none, wrong, or for an agent not exposed to the peer.
  let [s, v] = await rpc(t, path, "", null, "SendMessage", okParams);
  expect([s, codeOf(v)]).toEqual([401, E.INVALID_REQUEST]);
  [s] = await rpc(t, path, t.bob, null, "SendMessage", okParams);
  expect(s).toBe(401);
  const helperPath = `/a2a/${t.pid}/${helper}`;
  [s] = await rpc(t, helperPath, token, null, "SendMessage", okParams);
  expect(s).toBe(401);
  const card = await t.srv.send(`${helperPath}/.well-known/agent-card.json`, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(card.status).toBe(401);
  // The protocol version, the method, the content.
  const code = async (version: string | null, method: string, params: unknown) =>
    codeOf((await rpc(t, path, token, version, method, params))[1]);
  expect(await code("0.3", "SendMessage", okParams)).toBe(E.VERSION_NOT_SUPPORTED);
  expect(await code("1.0", "Nope", {})).toBe(E.METHOD_NOT_FOUND);
  expect(await code(null, "SendStreamingMessage", okParams)).toBe(E.UNSUPPORTED_OPERATION);
  const data = {
    message: {
      messageId: "k-2",
      role: "ROLE_USER",
      parts: [{ data: { kind: "chart" }, mediaType: "application/json" }],
    },
  };
  expect(await code(null, "SendMessage", data)).toBe(E.CONTENT_TYPE_NOT_SUPPORTED);
  const agentRole = { message: { messageId: "k-3", role: "ROLE_AGENT", parts: [{ text: "hi" }] } };
  expect(await code(null, "SendMessage", agentRole)).toBe(E.INVALID_PARAMS);
  expect(await code(null, "SendMessage", text("k-4", "  "))).toBe(E.INVALID_PARAMS);
  expect(await code(null, "SendMessage", text("k-5", "x".repeat(BODY_CHARS + 1)))).toBe(
    E.INVALID_PARAMS,
  );
  expect(await code(null, "SendMessage", { nope: 1 })).toBe(E.INVALID_PARAMS);
  const unknown = text("k-6", "hi");
  (unknown.message as Json).taskId = "no-such-task";
  expect(await code(null, "SendMessage", unknown)).toBe(E.TASK_NOT_FOUND);
  [s, v] = await rpc(t, path, token, null, "SendMessage", okParams);
  expect(s).toBe(200);
  expect(typeof (taskOf(v).id as unknown)).toBe("string");
  // Not JSON-RPC at all.
  const r = await t.srv.send(path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: "{",
  });
  expect(codeOf((await r.json()) as Json)).toBe(E.PARSE_ERROR);
});
