/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Removal and coming back (hitmeup-server tests/membership.rs; its invite
// cases are in the invite tests): removal ends access and pauses the
// member's agents; a member who comes back keeps the id and starts fresh.

import { expect, test } from "bun:test";
import { agent, token as agentToken } from "./agent.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";
import { connect, recv, silent, subscribe } from "./ws.ts";

const invite = (t: Team, who: string, role: string) =>
  call(t.srv, "POST", "/v1/projects/shop/invites", who, { role });
const accept = (t: Team, who: string, tok: string) =>
  call(t.srv, "POST", `/v1/invites/${tok}/accept`, who);
const remove = (t: Team, who: string, member: string) =>
  call(t.srv, "DELETE", `/v1/projects/shop/members/${member}`, who);

test("removal ends access and pauses their agents", async () => {
  const t = await team();
  const agentTok = await agentToken(t.srv, await agent(t, t.bob, "builder", 1));
  await t.sent(t.alex, { chat: "#ops", body: "@bob please" });
  const ws = await connect(t.srv, t.bob);
  await subscribe(ws, ["project:shop"]);
  // Who may remove whom.
  await expectError(await remove(t, t.carol, "dave"), 403, "scope.forbidden");
  await ok(call(t.srv, "PATCH", "/v1/projects/shop/members/carol", t.alex, { role: "admin" }));
  await expectError(await remove(t, t.carol, "alex"), 403, "scope.forbidden");
  await expectError(await remove(t, t.alex, "alex"), 409, "scope.last_owner");
  expect((await remove(t, t.carol, "bob")).status).toBe(204);
  await expectError(await remove(t, t.carol, "bob"), 404, "address.not_found");
  for (const path of ["/v1/projects/shop", "/v1/projects/shop/chats/%23ops/messages"]) {
    await expectError(await t.get(t.bob, path), 404, "address.not_found");
  }
  expect(await t.inbox(t.bob, "?state=all")).toEqual([]);
  expect((await ok(t.get(t.bob, "/v1/projects"))).items).toEqual([]);
  await t.sent(t.alex, { chat: "#*", body: "after" });
  await silent(ws);
  ws.socket.close();
  // Their agent is paused and its session ended.
  await expectError(
    await t.send(agentTok, { chat: "#*", body: "still here?" }),
    401,
    "auth.invalid",
  );
  expect((await ok(t.get(t.alex, "/v1/projects/shop/agents/builder"))).paused).toBe(true);
});

test("coming back keeps the id and starts fresh", async () => {
  const t = await team();
  const members = (await ok(t.get(t.alex, "/v1/projects/shop/members"))).items as Json[];
  const before = members.find((m) => m.name === "carol")?.id;
  await t.sent(t.alex, { chat: "#ops", body: "@carol old" });
  expect((await remove(t, t.alex, "carol")).status).toBe(204);
  await t.sent(t.alex, { chat: "#*", body: "while away" });
  const tok = String((await ok(invite(t, t.alex, "member"))).token);
  const back = await ok(accept(t, t.carol, tok));
  // Principal ids are for life.
  expect((back.principal as Json).id).toBe(before);
  // No group seats come back; old wakes are history.
  await expectError(
    await t.get(t.carol, "/v1/projects/shop/chats/%23ops/messages"),
    404,
    "address.not_found",
  );
  expect(await t.inbox(t.carol, "?attention=wake")).toEqual([]);
  // A stream follows from the new join.
  const ws = await connect(t.srv, t.carol);
  await subscribe(ws, ["inbox"]);
  const m = await t.sent(t.alex, { chat: "#*", body: "@carol welcome back" });
  const n = await recv(ws);
  expect((n.data as Json).message_id).toBe((m.message as Json).id);
  ws.socket.close();
});
