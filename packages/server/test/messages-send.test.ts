/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Sending and wake vs passive fan-out (hitmeup-server tests/messages.rs and
// tests/messages_limits.rs): the parts a send's reply shows. The inbox and
// reading checks of the same tests come with those routes.

import { expect, test } from "bun:test";
import { BODY_CHARS } from "@hitmeup/proto";
import { expectError, testServer } from "./support.ts";
import { call, type Json, ok, team } from "./team.ts";

const names = (v: Json) => (v.notified as Json[]).map((n) => String(n.name)).sort();

test("a role mention wakes only matching members", async () => {
  const t = await team();
  const r = await t.send(t.alex, { chat: "#ops", body: "Build 812 failed. %developer @dave" });
  expect(r.status).toBe(201);
  const v = (await r.json()) as Json;
  // The audience is the chat: bob and carol, not dave.
  expect(v.recipients).toBe(2);
  expect(v.quiet).toBe(1);
  const notified = v.notified as Json[];
  expect(notified).toEqual([{ id: notified[0]?.id, name: "bob", reason: "role" }]);
  const m = v.message as Json;
  expect((m.chat as Json).name).toBe("ops");
  expect((m.from as Json).name).toBe("alex");
  const mentions = m.mentions as Json[];
  const role = mentions.find((x) => x.type === "role") as Json;
  expect(((role.resolved as Json[])[0] as Json).name).toBe("bob");
  // A mention outside the chat wakes nobody.
  const dave = mentions.find((x) => x.type === "principal") as Json;
  expect(dave.resolved).toEqual([]);
});

test("DMs, #* and notify selectors", async () => {
  const t = await team();
  const v = await t.sent(t.alex, { chat: "dm:@bob", body: "quick question" });
  expect((v.notified as Json[])[0]?.reason).toBe("dm");
  const dmId = String(((v.message as Json).chat as Json).id);
  // The same participants reuse the thread.
  const again = await t.sent(t.bob, { chat: "dm:@alex", body: "sure" });
  expect(((again.message as Json).chat as Json).id).toBe(dmId);
  // A DM thread is also addressable by its id, only by its participants.
  const byId = await t.sent(t.bob, { chat: dmId.toLowerCase(), body: "by id" });
  expect(((byId.message as Json).chat as Json).id).toBe(dmId);
  await expectError(
    await t.send(t.carol, { chat: dmId, body: "let me in" }),
    404,
    "address.not_found",
  );
  // #* is everyone, dave included.
  const all = await t.sent(t.carol, { chat: "#*", body: "lunch?" });
  expect([all.recipients, all.quiet]).toEqual([3, 3]);
  // notify narrows inside the chat.
  const n = await t.sent(t.alex, {
    chat: "#ops",
    notify: "#ops[role=developer]",
    body: "heads up",
  });
  expect((n.notified as Json[]).map((x) => x.reason)).toEqual(["notify"]);
  await expectError(
    await t.send(t.alex, { chat: "#ops", notify: "#review", body: "x" }),
    400,
    "address.syntax",
  );
  // wake: all needs owner or admin.
  await expectError(
    await t.send(t.bob, { chat: "#ops", wake: "all", body: "x" }),
    403,
    "scope.forbidden",
  );
  const w = await t.sent(t.alex, { chat: "#ops", wake: "all", body: "release at 5" });
  expect(w.quiet).toBe(0);
});

test("the agents selector covers agents and services", async () => {
  const t = await team();
  t.srv.addAgent(t.pid, "ci-bot", "agent");
  t.srv.addAgent(t.pid, "deployer", "service");
  await t.join("ops", "ci-bot", "member");
  await t.join("ops", "deployer", "member");
  const v = await t.sent(t.alex, { chat: "#ops", notify: "#ops:agents", body: "rebuild" });
  // Humans stay passive.
  expect(names(v)).toEqual(["ci-bot", "deployer"]);
  expect(v.recipients).toBe(4);
  const h = await t.sent(t.alex, { chat: "#ops", notify: "#ops:humans", body: "standup" });
  expect(names(h)).toEqual(["bob", "carol"]);
});

test("posting rules", async () => {
  const t = await team();
  await expectError(await t.send(t.dave, { chat: "#ops", body: "hi" }), 404, "address.not_found");
  await t.join("ops", "carol", "reader");
  await expectError(await t.send(t.carol, { chat: "#ops", body: "hi" }), 403, "scope.forbidden");
  // The longest body posts whole, one character more is refused.
  const r = await t.send(t.alex, { chat: "#ops", body: "😀".repeat(BODY_CHARS) });
  expect(r.status).toBe(201);
  await expectError(
    await t.send(t.alex, { chat: "#ops", body: "x".repeat(BODY_CHARS + 1) }),
    413,
    "limits.body_too_long",
  );
  await expectError(
    await t.send(t.alex, { chat: "#ops", body: "x", deliver_within: "10m" }),
    400,
    "feature.unavailable",
  );
  await expectError(await t.send(t.alex, { chat: "#nope", body: "x" }), 404, "address.not_found");
  await expectError(
    await call(t.srv, "POST", "/v1/projects/shop/groups", t.alex, { name: "all" }),
    409,
    "name.taken",
  );
});

test("fan-out and active inbox limits", async () => {
  const srv = testServer();
  srv.state.msgLimits = { ...srv.state.msgLimits, fanout: 2, inboxWake: 2 };
  const t = await team(srv);
  // #* has 3 recipients.
  await expectError(await t.send(t.alex, { chat: "#*", body: "all hands" }), 413, "limits.fanout");
  // Overlapping selectors count bob once.
  const v = await t.sent(t.alex, { chat: "#ops", body: "1 %developer @bob" });
  expect((v.notified as Json[]).length).toBe(1);
  await t.sent(t.alex, { chat: "#ops", body: "2 %developer" });
  await expectError(
    await t.send(t.alex, { chat: "#ops", body: "3 %developer" }),
    429,
    "limits.inbox_full",
  );
  // Passive copies don't consume active capacity.
  await t.sent(t.alex, { chat: "#ops", body: "fyi" });
});

test("a keyed send replays its stored reply", async () => {
  const t = await team();
  const post = (key: string, body: unknown) =>
    t.srv.send("/v1/projects/shop/messages", {
      method: "POST",
      headers: {
        "Hmu-Version": "1",
        "Idempotency-Key": key,
        authorization: `Bearer ${t.alex}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const a = await post("k1", { chat: "#ops", body: "once %developer" });
  expect(a.status).toBe(201);
  const first = await a.json();
  const b = await post("k1", { body: "once %developer", chat: "#ops" });
  expect(b.status).toBe(201);
  // The replay is the stored reply.
  expect(await b.json()).toEqual(first);
  await expectError(
    await post("k1", { chat: "#ops", body: "other" }),
    409,
    "idempotency.key_reused",
  );
});

test("#all is a built-in group with the project id", async () => {
  const t = await team();
  const v = await t.sent(t.carol, { chat: "#*", body: "lunch?" });
  expect(((v.message as Json).chat as Json).id).toBe(t.pid);
  // No special powers in #all: a plain member can't wake everyone.
  await expectError(
    await t.send(t.dave, { chat: "#all", body: "hi", wake: "all" }),
    403,
    "scope.forbidden",
  );
});

test("a send's fields are checked before anything is looked up", async () => {
  const t = await team();
  const bad = [
    { chat: "#ops", body: "  " },
    { chat: "#ops", body: "x", kind: "shout" },
    { chat: "#ops", body: "x", priority: "now" },
    { chat: "#ops", body: "x", wake: "some" },
    { chat: "#ops", body: "x", refs: { a: 1 } },
    { chat: "#ops", body: "x", ttl: "soon" },
    { chat: "#ops", body: "x", collect: "2d" },
    { chat: "#ops", body: "x", attachments: [{ name: "a/b", sha256: "0".repeat(64) }] },
  ];
  for (const b of bad) await expectError(await t.send(t.dave, b), 400, "request.invalid");
  const v = await ok(
    t.send(t.alex, { chat: "#ops", body: "with refs", refs: [{ url: "u" }], ttl: "1h" }),
  );
  const m = v.message as Json;
  expect(m.refs).toEqual([{ url: "u" }]);
  expect(m.expires_at).not.toBeNull();
});
