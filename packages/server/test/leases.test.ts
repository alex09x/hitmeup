/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Delivery leases between the sessions of one agent (hitmeup-server
// tests/leases.rs): take, conflicts, lapse, thread affinity, implicit takes,
// and notices for the holder only.

import { expect, test } from "bun:test";
import { act, broadcaster, itemOf, sentId, twoRuns } from "./lease-support.ts";
import { expectError } from "./support.ts";
import { call, ok, team } from "./team.ts";
import { connect, recv, silent, subscribe } from "./ws.ts";

test("one session takes and the others are refused", async () => {
  const t = await team();
  const [s1, s2] = await twoRuns(t);
  const m = await sentId(t, t.alex, { chat: "#*", body: "@builder build 812" });
  const v = await ok(act(t, s1.token, "take", m));
  expect([v.taken_by, v.state]).toEqual([s1.id, "delivered"]);
  const e = await expectError(await act(t, s2.token, "take", m), 409, "delivery.taken");
  expect(e.error.refetch).toBe(true);
  await expectError(await act(t, s2.token, "ack", m), 409, "delivery.taken");
  expect((await ok(act(t, s2.token, "read", m))).state).toBe("read");
  await ok(act(t, s1.token, "take", m));
  expect((await ok(act(t, s1.token, "ack", m))).state).toBe("acked");
  // People don't take; nobody takes what isn't theirs.
  const h = await sentId(t, t.alex, { chat: "dm:@bob", body: "hi" });
  await expectError(await act(t, t.bob, "take", h), 403, "scope.forbidden");
  await expectError(await act(t, s1.token, "take", h), 404, "address.not_found");
});

test("a lease lapses after ten minutes or when its session ends", async () => {
  const t = await team();
  const [s1, s2, d2] = await twoRuns(t);
  const m = await sentId(t, t.alex, { chat: "#*", body: "@builder one" });
  await ok(act(t, s1.token, "take", m));
  t.srv.clock.advance(10 * 60 * 1000 + 1);
  expect((await ok(act(t, s2.token, "take", m))).taken_by).toBe(s2.id);
  // Revoking s2's machine ends its session: s1 may take at once.
  const n = await sentId(t, t.alex, { chat: "#*", body: "@builder two" });
  await ok(act(t, s2.token, "take", n));
  const path = `/v1/projects/shop/agents/builder/devices/${d2.device_id}`;
  expect((await call(t.srv, "DELETE", path, t.bob)).status).toBe(204);
  expect((await ok(act(t, s1.token, "take", n))).taken_by).toBe(s1.id);
});

test("follow-ups go to the session that took the thread", async () => {
  const t = await team();
  const [s1, s2] = await twoRuns(t);
  const root = await sentId(t, t.alex, { chat: "#*", body: "@builder fix CI" });
  await ok(act(t, s1.token, "take", root));
  const w1 = await connect(t.srv, s1.token);
  const w2 = await connect(t.srv, s2.token);
  try {
    await subscribe(w1, ["inbox"]);
    await subscribe(w2, ["inbox"]);
    const f = await sentId(t, t.alex, { chat: "#*", body: "@builder also arm64", reply_to: root });
    const n = await recv(w1);
    expect([n.type, (n.data as Record<string, unknown>).message_id]).toEqual(["notice", f]);
    await silent(w2);
    expect((await itemOf(t, s2.token, f))?.taken_by).toBe(s1.id);
    // A new thread is anyone's: both runs are told.
    await t.sent(t.alex, { chat: "#*", body: "@builder new topic" });
    expect((await recv(w1)).type).toBe("notice");
    expect((await recv(w2)).type).toBe("notice");
  } finally {
    w1.socket.close();
    w2.socket.close();
  }
});

test("a reply takes the parent and respects another holder", async () => {
  const t = await team();
  const [s1, s2] = await twoRuns(t);
  // Replies in #all post to #all: that needs `broadcast`.
  await broadcaster(t, "builder");
  const m = await sentId(t, t.alex, { chat: "#*", body: "@builder status?" });
  await ok(act(t, s1.token, "take", m));
  await expectError(
    await t.send(s2.token, { chat: "#*", body: "me too", reply_to: m }),
    409,
    "delivery.taken",
  );
  await t.sent(s1.token, { chat: "#*", body: "green", reply_to: m });
  // An untaken delivery is taken by the reply itself.
  const n = await sentId(t, t.alex, { chat: "#*", body: "@builder and now?" });
  await t.sent(s2.token, { chat: "#*", body: "on it", reply_to: n });
  expect((await itemOf(t, s1.token, n))?.taken_by).toBe(s2.id);
});

test("an expired root carries no affinity", async () => {
  const t = await team();
  const [s1, s2] = await twoRuns(t);
  const root = await sentId(t, t.alex, { chat: "#*", body: "@builder fix CI", ttl: "1m" });
  // A reply in the thread before anyone took it: no holder of its own.
  const side = await sentId(t, t.alex, { chat: "#*", body: "note for later", reply_to: root });
  await ok(act(t, s1.token, "take", root));
  // The root expires; s1 stays active.
  t.srv.clock.advance(61_000);
  await ok(act(t, s1.token, "read", side));
  const f = await sentId(t, t.alex, { chat: "#*", body: "@builder still broken", reply_to: side });
  expect((await itemOf(t, s2.token, f))?.taken_by).toBeNull();
  // Either session may take it.
  await ok(act(t, s2.token, "take", f));
});
