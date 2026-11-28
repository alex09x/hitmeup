/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Agents and services taking part (hitmeup-server tests/agents_acting.rs):
// sending, reading, inbox and stream with their own tokens, bounded by their
// owner's rights and scope.

import { expect, test } from "bun:test";
import { agent, code, create, enroll, grant, key, token } from "./agent.ts";
import { broadcaster } from "./lease-support.ts";
import { expectError, testServer } from "./support.ts";
import { bodies, call, type Json, ok, type Team, team } from "./team.ts";
import { closed, connect, recv, subscribe } from "./ws.ts";

/** `name` owned by `owner`, signed in: its session token. */
const signedIn = async (t: Team, owner: string, name: string, seed: number) =>
  token(t.srv, await agent(t, owner, name, seed));
const msg = (v: Json) => v.message as Json;
const notified = (v: Json, name: string) => (v.notified as Json[]).some((n) => n.name === name);

test("an agent sends, reads and acks with its session", async () => {
  const t = await team();
  const tok = await signedIn(t, t.bob, "builder", 1);
  await t.join("ops", "builder", "member");
  const v = await t.sent(tok, { chat: "#ops", body: "build 812 green" });
  // The session that sent it is recorded.
  expect([(msg(v).from as Json).name, typeof msg(v).session]).toEqual(["builder", "string"]);
  expect(bodies(await ok(t.get(tok, "/v1/projects/shop/chats/%23ops/messages")))).toEqual([
    "build 812 green",
  ]);
  const m = await t.sent(t.alex, { chat: "#ops", body: "@builder rebuild arm64" });
  const items = await t.inbox(tok, "?attention=wake");
  expect((items[0]?.message as Json).id).toBe(msg(m).id);
  const r = await ok(call(t.srv, "POST", `/v1/projects/shop/deliveries/${msg(m).id}/ack`, tok));
  expect(r.state).toBe("acked");
  // Groups are visible to it; account endpoints are not.
  expect(Array.isArray((await ok(t.get(tok, "/v1/projects/shop/groups"))).items)).toBe(true);
  await expectError(await t.get(tok, "/v1/me"), 401, "auth.invalid");
  await expectError(
    await call(t.srv, "POST", "/v1/projects", tok, { name: "mine" }),
    401,
    "auth.invalid",
  );
  const child = await call(t.srv, "POST", "/v1/projects/shop/agents", tok, { name: "child" });
  await expectError(child, 401, "auth.invalid");
});

test("an agent acts only in its own project", async () => {
  const t = await team();
  const tok = await signedIn(t, t.alex, "builder", 1);
  await ok(call(t.srv, "POST", "/v1/projects", t.alex, { name: "lab" }));
  await expectError(
    await t.get(tok, "/v1/projects/lab/chats/all/messages"),
    404,
    "address.not_found",
  );
  const r = await call(t.srv, "POST", "/v1/projects/lab/messages", tok, { chat: "#*", body: "hi" });
  await expectError(r, 404, "address.not_found");
  await t.sent(tok, { chat: "dm:@dave", body: "hello shop" });
  const forged = await t.get("hmu_a_01JD7K3N8P5Q2R9S4T6V8W0X1Y_forged", "/v1/projects/shop/groups");
  await expectError(forged, 401, "auth.invalid");
});

test("the owner bounds what the agent may do in a group", async () => {
  const t = await team();
  const tok = await signedIn(t, t.dave, "spy", 1);
  // dave is not in #ops: his agent can't be admitted.
  const seat = await call(t.srv, "PUT", "/v1/projects/shop/groups/ops/members/spy", t.alex, {
    role: "member",
  });
  await expectError(seat, 403, "scope.owner_lacks_rights");
  const lab = await call(t.srv, "POST", "/v1/projects/shop/groups", t.alex, {
    name: "lab",
    members: ["@spy"],
  });
  await expectError(lab, 403, "scope.owner_lacks_rights");
  // A valid admission, then dave leaves: the agent keeps its seat but loses what came through its owner.
  await t.join("ops", "dave", "member");
  await t.join("ops", "spy", "member");
  await t.leave("ops", "dave");
  const g = await ok(t.get(t.alex, "/v1/projects/shop/groups/ops"));
  expect((g.members as Json[]).find((m) => m.name === "spy")?.owner_lacks_rights).toBe(true);
  // No delivery to an agent whose owner has no place in the group.
  expect(notified(await t.sent(t.alex, { chat: "#ops", body: "secret @spy" }), "spy")).toBe(false);
  await expectError(
    await t.get(tok, "/v1/projects/shop/chats/%23ops/messages"),
    404,
    "address.not_found",
  );
  await expectError(
    await t.send(tok, { chat: "#ops", body: "let me in" }),
    403,
    "scope.owner_lacks_rights",
  );
  // Making dave a sponsor lets his agent take part; dave still has no seat.
  await t.join("ops", "dave", "sponsor");
  await t.sent(tok, { chat: "#ops", body: "thanks" });
  const page = await ok(t.get(tok, "/v1/projects/shop/chats/%23ops/messages"));
  expect((page.items as Json[]).length >= 2).toBe(true);
  await expectError(
    await t.get(t.dave, "/v1/projects/shop/chats/%23ops/messages"),
    404,
    "address.not_found",
  );
  // An owner who is only a reader lets the agent read, not post.
  await t.join("ops", "dave", "reader");
  expect((await t.get(tok, "/v1/projects/shop/chats/%23ops/messages")).ok).toBe(true);
  await expectError(
    await t.send(tok, { chat: "#ops", body: "x" }),
    403,
    "scope.owner_lacks_rights",
  );
});

test("agent reply chains hit the loop guard and a human resets them", async () => {
  const t = await team();
  const a = await signedIn(t, t.alex, "ping", 1);
  const b = await signedIn(t, t.alex, "pong", 2);
  await broadcaster(t, "ping");
  await broadcaster(t, "pong");
  let last = msg(await t.sent(t.alex, { chat: "#*", body: "start" })).id;
  for (let hop = 1; hop <= 8; hop++) {
    const v = await t.sent(hop % 2 === 1 ? a : b, {
      chat: "#*",
      body: `hop ${hop}`,
      reply_to: last,
    });
    expect(msg(v).hops).toBe(hop);
    last = msg(v).id;
  }
  await expectError(
    await t.send(a, { chat: "#*", body: "hop 9", reply_to: last }),
    422,
    "loop_guard.max_hops",
  );
  const h = await t.sent(t.bob, { chat: "#*", body: "stop, humans here", reply_to: last });
  expect(msg(h).hops).toBe(0);
  expect(msg(await t.sent(a, { chat: "#*", body: "ok", reply_to: msg(h).id })).hops).toBe(1);
});

test("agents are rate limited and people are not", async () => {
  const srv = testServer();
  srv.state.msgLimits = { ...srv.state.msgLimits, agentMessagesPer10m: 3 };
  const t = await team(srv);
  const tok = await signedIn(t, t.bob, "chatty", 1);
  await broadcaster(t, "chatty");
  for (let i = 0; i < 3; i++) await t.sent(tok, { chat: "#*", body: `m${i}` });
  const r = await t.send(tok, { chat: "#*", body: "one too many" });
  expect(r.headers.get("retry-after")).not.toBeNull();
  const e = await expectError(r, 429, "rate_limit.agent");
  expect(e.error.retryable).toBe(true);
  for (let i = 0; i < 5; i++) await t.sent(t.bob, { chat: "#*", body: `human ${i}` });
  t.srv.clock.advance(10 * 60 * 1000);
  // A fresh device (its session expired with the clock).
  const d = await enroll(t.srv, "shop", "chatty", await code(t, t.bob, "chatty"), key(9));
  await t.sent(await token(t.srv, d), { chat: "#*", body: "later" });
});

test("the wake policy makes unlisted senders passive", async () => {
  const t = await team();
  const tok = await signedIn(t, t.bob, "builder", 1);
  await ok(
    call(t.srv, "PATCH", "/v1/projects/shop/agents/builder", t.bob, {
      wake_from: ["owner", "#ops"],
    }),
  );
  expect(notified(await t.sent(t.bob, { chat: "#*", body: "@builder owner" }), "builder")).toBe(
    true,
  );
  expect(
    notified(await t.sent(t.carol, { chat: "#*", body: "@builder ops member" }), "builder"),
  ).toBe(true);
  const v = await t.sent(t.dave, { chat: "#*", body: "@builder stranger" });
  // dave is neither the owner nor in #ops: still delivered, passively.
  expect([notified(v, "builder"), v.recipients]).toEqual([false, 4]);
  const passive = await t.inbox(tok, "?attention=passive");
  expect(passive.some((d) => (d.message as Json).body === "@builder stranger")).toBe(true);
});

test("service tokens post and read only within scope", async () => {
  const t = await team();
  await ok(create(t, t.bob, { name: "ci", kind: "service" }));
  await t.join("ops", "ci", "member");
  const path = "/v1/projects/shop/agents/ci/service-tokens";
  const tok = String((await ok(call(t.srv, "POST", path, t.bob, { scope: ["post:#ops"] }))).token);
  // Services have no sessions.
  expect(
    msg(await t.sent(tok, { chat: "#ops", body: "deploy 812 done" })).session ?? null,
  ).toBeNull();
  await expectError(await t.send(tok, { chat: "#*", body: "x" }), 403, "scope.forbidden");
  await expectError(
    await t.get(tok, "/v1/projects/shop/chats/%23ops/messages"),
    404,
    "address.not_found",
  );
  const wide = String(
    (await ok(call(t.srv, "POST", path, t.bob, { scope: ["post:#*", "read:#*"], rotate: true })))
      .token,
  );
  await expectError(await t.send(tok, { chat: "#ops", body: "old token" }), 401, "auth.invalid");
  expect(bodies(await ok(t.get(wide, "/v1/projects/shop/chats/%23ops/messages")))).toEqual([
    "deploy 812 done",
  ]);
  // `#*` in the scope is every group, but #all also needs `broadcast`.
  await expectError(
    await t.send(wide, { chat: "#*", body: "all hands from ci" }),
    403,
    "scope.forbidden",
  );
  await grant(t, "ci", ["post", "dm", "broadcast"]);
  await t.sent(wide, { chat: "#*", body: "all hands from ci" });
});

test("an agent streams its notices until it is paused", async () => {
  const t = await team();
  const tok = await signedIn(t, t.bob, "builder", 1);
  const ws = await connect(t.srv, tok);
  expect((await subscribe(ws, ["inbox"])).subscriptions).toEqual(["inbox"]);
  const m = await t.sent(t.carol, { chat: "#*", body: "@builder look" });
  const n = await recv(ws);
  expect([n.type, (n.data as Json).message_id]).toEqual(["notice", msg(m).id]);
  expect(((await subscribe(ws, ["project:lab"])).error as Json).code).toBe("address.not_found");
  await ok(call(t.srv, "POST", "/v1/projects/shop/agents/builder/pause", t.bob));
  expect(((await recv(ws)).error as Json).code).toBe("auth.invalid");
  await closed(ws);
});
