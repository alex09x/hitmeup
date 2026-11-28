/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The event stream (hitmeup-server tests/stream.rs). A refused upgrade is
// asked over plain HTTP: a WebSocket client is not told the status.

import { expect, test } from "bun:test";
import { call, type Json, ok, type Team, team } from "./team.ts";
import { connect, recv, silent, subscribe } from "./ws.ts";

const send = (t: Team, chat: string, body: string) => t.sent(t.alex, { chat, body });

/** The status of an upgrade request to `/v1/stream`, as plain HTTP. */
const upgradeStatus = async (t: Team, token: string, cursor?: string) =>
  (
    await t.srv.send(`/v1/stream${cursor === undefined ? "" : `?cursor=${cursor}`}`, {
      headers: { "Hmu-Version": "1", authorization: `Bearer ${token}` },
    })
  ).status;

const data = (f: Json) => f.data as Json;

test("notices only for wake deliveries, and delivery updates", async () => {
  const t = await team();
  const bob = await connect(t.srv, t.bob);
  const carol = await connect(t.srv, t.carol);
  expect(await subscribe(bob, ["inbox"])).toEqual({ type: "subscribed", subscriptions: ["inbox"] });
  await subscribe(carol, ["inbox"]);
  const sent = await send(t, "#ops", "Build failed %developer");
  const m = sent.message as Json;
  const n = await recv(bob);
  expect(n.type).toBe("notice");
  expect([data(n).message_id, data(n).reason, data(n).chat]).toEqual([m.id, "role", "ops"]);
  // Where it stands among the inbox rows.
  expect([data(n).seq, data(n).created_at]).toEqual([m.seq, m.created_at]);
  expect(typeof n.cursor).toBe("string");
  // Passive: no notice, and no timeline subscribed.
  await silent(carol);
  await ok(call(t.srv, "POST", `/v1/projects/shop/deliveries/${String(m.id)}/ack`, t.bob));
  const u = await recv(bob);
  expect([u.type, data(u).state]).toEqual(["delivery.updated", "acked"]);
  await silent(carol);
});

test("timelines are filtered by the read ACL", async () => {
  const t = await team();
  const dave = await connect(t.srv, t.dave);
  await subscribe(dave, ["project:shop"]);
  const bob = await connect(t.srv, t.bob);
  await subscribe(bob, ["chat:shop/#ops"]);
  await send(t, "#ops", "secret ops");
  await send(t, "#*", "hello all");
  const f = await recv(dave);
  expect(f.type).toBe("message.created");
  // dave can't read #ops.
  expect(data(f).body).toBe("hello all");
  await silent(dave);
  expect(data(await recv(bob)).body).toBe("secret ops");
  // #* is not in bob's chat subscription.
  await silent(bob);
  // Bad subscriptions get an error frame and the stream stays open.
  expect(((await subscribe(dave, ["project:nope"])).error as Json).code).toBe("address.not_found");
  expect(((await subscribe(dave, ["weather"])).error as Json).code).toBe("request.invalid");
});

test("resume from a cursor", async () => {
  const t = await team();
  let bob = await connect(t.srv, t.bob);
  await subscribe(bob, ["project:shop"]);
  await send(t, "#ops", "m1");
  const f = await recv(bob);
  expect(data(f).body).toBe("m1");
  const cursor = String(f.cursor);
  bob.socket.close();
  await send(t, "#ops", "m2");
  await send(t, "#*", "m3");
  bob = await connect(t.srv, t.bob, cursor);
  await subscribe(bob, ["project:shop"]);
  const a = await recv(bob);
  const b = await recv(bob);
  expect([data(a).body, data(b).body]).toEqual(["m2", "m3"]);
  expect(Number(data(a).seq)).toBeLessThan(Number(data(b).seq));
  await silent(bob);
  expect(await upgradeStatus(t, t.bob, "not-a-cursor")).toBe(400);
  expect(await upgradeStatus(t, "nope")).toBe(401);
});

test("an inbox subscriber hears of changes to its own work only", async () => {
  const t = await team();
  const bob = await connect(t.srv, t.bob);
  const carol = await connect(t.srv, t.carol);
  await subscribe(bob, ["inbox"]);
  await subscribe(carol, ["inbox"]);
  // Work for bob (his role); carol's copy is passive.
  const sent = await send(t, "#ops", "Build failed %developer");
  const id = String((sent.message as Json).id);
  expect((await recv(bob)).type).toBe("notice");
  const path = `/v1/projects/shop/messages/${id}`;
  await ok(call(t.srv, "PATCH", path, t.alex, { body: "Build failed again %developer" }));
  const e = await recv(bob);
  expect([e.type, data(e).body]).toEqual(["message.edited", "Build failed again %developer"]);
  expect((await call(t.srv, "DELETE", path, t.alex)).status).toBe(204);
  const d = await recv(bob);
  expect([d.type, data(d).message_id]).toEqual(["message.deleted", id]);
  // carol had no work in it and follows no timeline: nothing.
  await silent(carol);
  // Other messages are not bob's work: nothing either.
  await send(t, "#ops", "lunch?");
  await silent(bob);
});
