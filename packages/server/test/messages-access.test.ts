/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The read ACL on every path (hitmeup-server tests/messages_access.rs):
// leaving a group, sponsors, auditors and the `from_join` boundary.

import { expect, test } from "bun:test";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { expectError, testServer } from "./support.ts";
import { bodies, call, type Json, login, ok, team } from "./team.ts";

const idOf = (v: Json) => String((v.message as Json).id);

test("leaving a group ends read access to received messages", async () => {
  const t = await team();
  const id = idOf(await t.sent(t.alex, { chat: "#ops", body: "rotate keys %developer" }));
  expect((await t.inbox(t.bob, "")).length).toBe(1);
  await t.leave("ops", "bob");
  for (const path of [
    `/v1/projects/shop/messages/${id}`,
    `/v1/projects/shop/threads/${id}`,
    "/v1/projects/shop/chats/%23ops/messages",
  ]) {
    await expectError(await t.get(t.bob, path), 404, "address.not_found");
  }
  expect(await t.inbox(t.bob, "")).toEqual([]);
  expect(await t.inbox(t.bob, "?state=all")).toEqual([]);
  const r = await call(t.srv, "POST", `/v1/projects/shop/deliveries/${id}/ack`, t.bob);
  await expectError(r, 404, "address.not_found");
  // Rejoining restores access (#ops shows all history).
  await t.join("ops", "bob", "member");
  expect((await t.inbox(t.bob, "")).length).toBe(1);
});

test("sponsors have no seat", async () => {
  const t = await team();
  await t.join("ops", "dave", "sponsor");
  const v = await t.sent(t.alex, { chat: "#ops", body: "status? @dave" });
  // bob and carol; the sponsor gets no delivery.
  expect(v.recipients).toBe(2);
  await expectError(
    await t.get(t.dave, `/v1/projects/shop/messages/${idOf(v)}`),
    404,
    "address.not_found",
  );
  await expectError(
    await t.get(t.dave, "/v1/projects/shop/chats/%23ops/messages"),
    404,
    "address.not_found",
  );
  await expectError(await t.send(t.dave, { chat: "#ops", body: "hi" }), 404, "address.not_found");
  expect(await t.inbox(t.dave, "?state=all")).toEqual([]);
});

test("auditors read everything but have no seat", async () => {
  const t = await team();
  const [erin, acc] = login(t.srv, "erin");
  const a = accountById(t.srv.db, acc);
  if (a === null) throw new Error("erin's account");
  t.srv.addProjectMember(t.pid, a, "member", true);
  const v = await t.sent(t.bob, { chat: "dm:@carol", body: "between us" });
  const id = idOf(v);
  const dm = String(((v.message as Json).chat as Json).id);
  expect((await ok(t.get(erin, `/v1/projects/shop/messages/${id}`))).body).toBe("between us");
  expect(bodies(await ok(t.get(erin, `/v1/projects/shop/chats/${dm}/messages`)))).toEqual([
    "between us",
  ]);
  // An ordinary outsider can't.
  await expectError(
    await t.get(t.dave, `/v1/projects/shop/messages/${id}`),
    404,
    "address.not_found",
  );
  // Audit gives no deliveries and no posting.
  expect(await t.inbox(erin, "?state=all")).toEqual([]);
  await expectError(await t.send(erin, { chat: "#ops", body: "hi" }), 404, "address.not_found");
  const r = await call(t.srv, "POST", `/v1/projects/shop/deliveries/${id}/read`, erin);
  await expectError(r, 404, "address.not_found");
});

test("from_join orders by sequence, not time", async () => {
  const t = await team();
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/groups", t.alex, { name: "sec", history: "from_join" }),
  );
  // The clock never moves: every step lands in the same millisecond.
  await t.sent(t.alex, { chat: "#sec", body: "before" });
  await t.join("sec", "dave", "member");
  await t.sent(t.alex, { chat: "#sec", body: "after" });
  expect(bodies(await ok(t.get(t.dave, "/v1/projects/shop/chats/%23sec/messages")))).toEqual([
    "after",
  ]);
  // Leave and rejoin: the new join is the boundary.
  await t.leave("sec", "dave");
  await t.sent(t.alex, { chat: "#sec", body: "away" });
  await t.join("sec", "dave", "member");
  await t.sent(t.alex, { chat: "#sec", body: "back" });
  expect(bodies(await ok(t.get(t.dave, "/v1/projects/shop/chats/%23sec/messages")))).toEqual([
    "back",
  ]);
});

test("losing access frees the active inbox", async () => {
  const srv = testServer();
  srv.state.msgLimits = { ...srv.state.msgLimits, inboxWake: 2, inboxUrgentReserve: 0 };
  const t = await team(srv);
  // bob: a full wake inbox in #ops, then removed from #ops.
  for (let i = 0; i < 2; i++) await t.sent(t.alex, { chat: "#ops", body: `${i} %developer` });
  await expectError(
    await t.send(t.alex, { chat: "dm:@bob", body: "full" }),
    429,
    "limits.inbox_full",
  );
  await t.leave("ops", "bob");
  expect(await t.inbox(t.bob, "")).toEqual([]);
  await t.sent(t.alex, { chat: "dm:@bob", body: "after leaving" });
  // carol: the same through a sponsor downgrade.
  for (let i = 0; i < 2; i++) await t.sent(t.alex, { chat: "#ops", body: `${i} @carol` });
  await t.join("ops", "carol", "sponsor");
  await t.sent(t.alex, { chat: "dm:@carol", body: "after downgrade" });
  // Rejoining shows the old deliveries again, marked as retired.
  await t.join("ops", "carol", "member");
  const items = await t.inbox(t.carol, "?attention=wake");
  expect([items.length, items.filter((d) => d.retired === "access_revoked").length]).toEqual([
    3, 2,
  ]);
});
