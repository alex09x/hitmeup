/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What an agent may do on top of its seat (hitmeup-server
// tests/agent_rights.rs): its owner's history boundary, losing the owner's
// seat, capabilities, narrowed sessions, canonical scopes and the `#group`
// wake rule. The stream parts come with the stream.

import { expect, test } from "bun:test";
import {
  agent,
  challenge,
  create,
  grant,
  renew,
  session,
  signed,
  signedFor,
  signedRenew,
} from "./agent.ts";
import { expectError, post, testServer } from "./support.ts";
import { bodies, call, type Json, ok, type Team, team } from "./team.ts";

/** A service token of `ci` (owned by bob) with `scope`. */
async function serviceToken(t: Team, scope: unknown): Promise<string> {
  return String(
    (await ok(call(t.srv, "POST", "/v1/projects/shop/agents/ci/service-tokens", t.bob, { scope })))
      .token,
  );
}

/** A signed-in agent `name` of `owner`, its session narrowed to `scope` when given; its token. */
async function tokenOf(
  t: Team,
  owner: string,
  name: string,
  seed: number,
  scope?: unknown,
): Promise<string> {
  const d = await agent(t, owner, name, seed);
  if (scope === undefined) return String((await session(t.srv, d)).token);
  // The requested scope is part of the signed proof.
  const [c, exp] = await challenge(t.srv, d);
  const s = await ok(
    post(t.srv, "/v1/agent-auth/session", signedFor(d, c, exp, null, { op: "open", scope })),
  );
  return String(s.token);
}

const msgPath = (id: unknown) => `/v1/projects/shop/messages/${String(id)}`;
const id = (v: Json) => (v.message as Json).id;

test("service tokens need explicit DM grants", async () => {
  const t = await team();
  await ok(create(t, t.bob, { name: "ci", kind: "service" }));
  await t.join("ops", "ci", "member");
  const postOnly = await serviceToken(t, ["post:#ops", "read:#ops"]);
  // Sending a DM needs post:dm.
  await expectError(
    await t.send(postOnly, { chat: "dm:@dave", body: "hi" }),
    403,
    "scope.forbidden",
  );
  // A DM TO the service is still delivered, but this token can't read it: not by id, not in the inbox, not to ack.
  const dm = id(await t.sent(t.dave, { chat: "dm:@ci", body: "secret" }));
  await expectError(await t.get(postOnly, msgPath(dm)), 404, "address.not_found");
  expect(await t.inbox(postOnly, "?state=all")).toEqual([]);
  const ack = `/v1/projects/shop/deliveries/${String(dm)}/ack`;
  await expectError(await call(t.srv, "POST", ack, postOnly), 404, "address.not_found");
  // read:dm reads it; post:dm sends.
  const reader = await serviceToken(t, ["read:dm"]);
  expect((await ok(t.get(reader, msgPath(dm)))).body).toBe("secret");
  expect((await t.inbox(reader, "")).length).toBe(1);
  await ok(call(t.srv, "POST", ack, reader));
  await expectError(await t.send(reader, { chat: "dm:@dave", body: "hi" }), 403, "scope.forbidden");
  await t.sent(await serviceToken(t, ["post:dm"]), { chat: "dm:@dave", body: "hi" });
});

test("the owner's join bounds the agent's history", async () => {
  const t = await team();
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/groups", t.alex, {
      name: "sec",
      history: "from_join",
      members: ["@bob"],
    }),
  );
  const tok = await tokenOf(t, t.bob, "builder", 1);
  await t.join("sec", "builder", "member");
  await t.sent(t.alex, { chat: "#sec", body: "m0" });
  // bob leaves; a message is posted; bob comes back.
  await t.leave("sec", "bob");
  const away = id(await t.sent(t.alex, { chat: "#sec", body: "while away" }));
  await t.join("sec", "bob", "member");
  await t.sent(t.alex, { chat: "#sec", body: "after" });
  // Neither bob nor his agent (whose own seat is older) reads it.
  for (const who of [t.bob, tok]) {
    await expectError(await t.get(who, msgPath(away)), 404, "address.not_found");
    expect(bodies(await ok(t.get(who, "/v1/projects/shop/chats/%23sec/messages")))).toEqual([
      "after",
    ]);
  }
  await expectError(
    await t.send(tok, { chat: "#sec", body: "re", reply_to: away }),
    404,
    "address.not_found",
  );
  // No delivery for it.
  expect((await t.inbox(tok, "?state=all")).some((d) => (d.message as Json).id === away)).toBe(
    false,
  );
});

test("an owner leaving a group frees their agent's inbox", async () => {
  const srv = testServer();
  srv.state.msgLimits = { ...srv.state.msgLimits, inboxWake: 2, inboxUrgentReserve: 0 };
  const t = await team(srv);
  const tok = await tokenOf(t, t.bob, "builder", 1);
  await t.join("ops", "builder", "member");
  for (let i = 0; i < 2; i++) await t.sent(t.alex, { chat: "#ops", body: `@builder ${i}` });
  await expectError(
    await t.send(t.dave, { chat: "dm:@builder", body: "full" }),
    429,
    "limits.inbox_full",
  );
  // bob leaves #ops: the agent keeps its seat but can't read #ops any more,
  // so those deliveries are retired and stop taking slots.
  await t.leave("ops", "bob");
  await t.sent(t.dave, { chat: "dm:@builder", body: "now?" });
  expect(bodies({ items: await t.inbox(tok, "") })).toEqual(["now?"]);
});

test("capabilities bound what an agent may send", async () => {
  const t = await team();
  const tok = await tokenOf(t, t.bob, "builder", 1);
  expect((await ok(t.get(t.bob, "/v1/projects/shop/agents/builder"))).capabilities).toEqual([
    "dm",
    "post",
  ]);
  // Defaults: groups and DMs, not #all, not urgent.
  const e = await expectError(
    await t.send(tok, { chat: "#*", body: "everyone" }),
    403,
    "scope.forbidden",
  );
  expect(String(e.error.hint)).toContain("broadcast");
  await t.sent(tok, { chat: "dm:@dave", body: "hi" });
  await expectError(
    await t.send(tok, { chat: "dm:@dave", body: "now!", priority: "urgent" }),
    403,
    "scope.forbidden",
  );
  // Only an admin grants them, not the agent's owner.
  const path = "/v1/projects/shop/agents/builder";
  await expectError(
    await call(t.srv, "PATCH", path, t.bob, { capabilities: ["broadcast"] }),
    403,
    "scope.forbidden",
  );
  expect((await call(t.srv, "PATCH", path, t.alex, { capabilities: ["fly"] })).status).toBe(400);
  await grant(t, "builder", ["post", "dm", "broadcast", "urgent"]);
  await t.sent(tok, { chat: "#*", body: "everyone" });
  await t.sent(tok, { chat: "dm:@dave", body: "now!", priority: "urgent" });
  // Taking `dm` away stops DMs.
  await grant(t, "builder", ["post"]);
  await expectError(await t.send(tok, { chat: "dm:@dave", body: "x" }), 403, "scope.forbidden");
});

test("a narrowed session keeps to its scope", async () => {
  const t = await team();
  const ro = await tokenOf(t, t.bob, "builder", 1, ["read:#ops"]);
  await t.join("ops", "builder", "member");
  await t.sent(t.alex, { chat: "#ops", body: "status?" });
  expect(bodies(await ok(t.get(ro, "/v1/projects/shop/chats/%23ops/messages")))).toEqual([
    "status?",
  ]);
  for (const chat of ["#ops", "dm:@dave"]) {
    await expectError(await t.send(ro, { chat, body: "x" }), 403, "scope.forbidden");
  }
  await expectError(
    await t.get(ro, "/v1/projects/shop/chats/all/messages"),
    404,
    "address.not_found",
  );
  // The session shows its canonical scope; a bad scope is refused, and a renewal can't widen it.
  const d = await agent(t, t.bob, "helper", 2);
  const open = (c: string, exp: string, scope: unknown) =>
    signedFor(d, c, exp, null, { op: "open", scope });
  let [c, exp] = await challenge(t.srv, d);
  await expectError(
    await post(t.srv, "/v1/agent-auth/session", open(c, exp, ["read:#nosuch"])),
    400,
    "request.invalid",
  );
  // The scope is signed: stripping or widening it after signing fails.
  [c, exp] = await challenge(t.srv, d);
  const { scope: _, ...stripped } = open(c, exp, ["read:#ops"]);
  await expectError(
    await post(t.srv, "/v1/agent-auth/session", stripped),
    401,
    "auth.challenge_invalid",
  );
  const wider = { ...open(c, exp, ["read:#ops"]), scope: ["read:#ops", "post:#*"] };
  await expectError(
    await post(t.srv, "/v1/agent-auth/session", wider),
    401,
    "auth.challenge_invalid",
  );
  [c, exp] = await challenge(t.srv, d);
  const s = await ok(post(t.srv, "/v1/agent-auth/session", open(c, exp, ["read:#OPS"])));
  // A renewal proof for that narrowed session can't open a new (unscoped) session instead.
  [c, exp] = await challenge(t.srv, d);
  const proof = signedRenew(d, c, exp, null, s);
  await expectError(
    await post(t.srv, "/v1/agent-auth/session", proof),
    401,
    "auth.challenge_invalid",
  );
  // ...and it renews only that session at that generation.
  const renewed = await ok(renew(t.srv, String(s.token), proof));
  expect((renewed.session as Json).scope).toEqual((s.session as Json).scope);
  [c, exp] = await challenge(t.srv, d);
  const stale = signedRenew(d, c, exp, null, s);
  await expectError(
    await renew(t.srv, String(renewed.token), stale),
    401,
    "auth.challenge_invalid",
  );
  const gid = (await ok(t.get(t.alex, "/v1/projects/shop/groups/ops"))).id;
  expect((s.session as Json).scope).toEqual([`read:g:${String(gid)}`]);
  [c, exp] = await challenge(t.srv, d);
  const b = { ...signed(d, c, exp), scope: ["post:#*"] };
  await expectError(await renew(t.srv, String(s.token), b), 400, "request.invalid");
});

test("scopes are stored by group id, whatever the spelling", async () => {
  const t = await team();
  await ok(create(t, t.bob, { name: "ci", kind: "service" }));
  await t.join("ops", "ci", "member");
  const path = "/v1/projects/shop/agents/ci/service-tokens";
  const v = await ok(call(t.srv, "POST", path, t.bob, { scope: ["POST:#OPS", "read:#Ops"] }));
  expect(v.scope).toEqual(["post:#ops", "read:#ops"]);
  const tok = String(v.token);
  await t.sent(tok, { chat: "#ops", body: "deploy done" });
  expect(bodies(await ok(t.get(tok, "/v1/projects/shop/chats/%23ops/messages")))).toEqual([
    "deploy done",
  ]);
  const all = String((await ok(call(t.srv, "POST", path, t.bob, { scope: ["read:#all"] }))).token);
  await t.sent(t.alex, { chat: "#*", body: "hello all" });
  expect(bodies(await ok(t.get(all, "/v1/projects/shop/chats/all/messages")))).toEqual([
    "hello all",
  ]);
  for (const bad of ["post:#nosuch", "write:#ops", "post:ops", "post"]) {
    await expectError(
      await call(t.srv, "POST", path, t.bob, { scope: [bad] }),
      400,
      "request.invalid",
    );
  }
});

test("a group wake rule needs the sender's effective place", async () => {
  const t = await team();
  await tokenOf(t, t.bob, "builder", 1);
  await ok(
    call(t.srv, "PATCH", "/v1/projects/shop/agents/builder", t.bob, { wake_from: ["#ops"] }),
  );
  // carol's agent sits in #ops through carol.
  const relay = await tokenOf(t, t.carol, "relay", 2);
  await t.join("ops", "relay", "member");
  const woke = (v: Json) => (v.notified as Json[]).some((n) => n.name === "builder");
  expect(woke(await t.sent(relay, { chat: "dm:@builder", body: "one" }))).toBe(true);
  // carol leaves #ops: relay keeps a seat, but no longer counts as #ops.
  await t.leave("ops", "carol");
  expect(woke(await t.sent(relay, { chat: "dm:@builder", body: "two" }))).toBe(false);
});

test("an agent announces only if its owner could", async () => {
  const t = await team();
  // bob (a member) owns builder; another admin makes builder a project admin with broadcast.
  const tok = await tokenOf(t, t.bob, "builder", 1);
  await grant(t, "builder", ["post", "dm", "broadcast"]);
  await ok(call(t.srv, "PATCH", "/v1/projects/shop/members/builder", t.alex, { role: "admin" }));
  const announce = { chat: "#*", body: "all hands", wake: "all" };
  await expectError(await t.send(tok, announce), 403, "scope.forbidden");
  // With an admin owner it may; when the owner is demoted, it can't.
  await ok(call(t.srv, "PATCH", "/v1/projects/shop/members/bob", t.alex, { role: "admin" }));
  await t.sent(tok, announce);
  await ok(call(t.srv, "PATCH", "/v1/projects/shop/members/bob", t.alex, { role: "member" }));
  await expectError(await t.send(tok, announce), 403, "scope.forbidden");
});
