/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Retention routes, rights and views (hitmeup-server tests/retention.rs and
// the pinned case of tests/chat_list.rs). The file cases come with blobs,
// the stream case with the stream.

import { expect, test } from "bun:test";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import { newHub } from "../src/hub.ts";
import { getProjectDb } from "../src/projects.ts";
import { run } from "../src/routes/retention.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const DAY = 86_400_000;

const cleanup = (t: Team) => run(t.srv.db, t.srv.state.projects, newHub(), t.srv.clock.nowMs());

const path = (v: Json) => `/v1/projects/shop/messages/${String((v.message as Json).id)}`;

const set = (t: Team, who: string, chat: string, body: unknown) =>
  call(t.srv, "PUT", `/v1/projects/shop/chats/${chat.replace("#", "%23")}/retention`, who, body);

const project = (t: Team, who: string, body: unknown) =>
  call(t.srv, "PUT", "/v1/projects/shop/retention", who, body);

test("chats only shorten, and only their admins or participants set it", async () => {
  const t = await team();
  // Project: attachments 90 days by default; a chat can't go over it.
  expect(await ok(t.get(t.bob, "/v1/projects/shop/retention"))).toEqual({
    messages: "forever",
    attachments: "90d",
  });
  await expectError(await set(t, t.alex, "#ops", { attachments: "100d" }), 403, "scope.forbidden");
  await ok(set(t, t.alex, "#ops", { attachments: "1d" }));
  const v = await ok(set(t, t.alex, "#ops", { attachments: "inherit" }));
  expect([(v.own as Json).attachments, (v.effective as Json).attachments]).toEqual([
    "inherit",
    "90d",
  ]);
  // A member isn't a group admin; a DM participant may shorten the DM.
  await expectError(await set(t, t.bob, "#ops", { messages: "7d" }), 403, "scope.forbidden");
  const dm = String(
    (((await t.sent(t.bob, { chat: "dm:@carol", body: "hi" })).message as Json).chat as Json).id,
  );
  await ok(set(t, t.carol, dm, { messages: "7d" }));
  await expectError(await set(t, t.dave, dm, { messages: "1d" }), 404, "address.not_found");
  // Only project admins change the project's.
  await expectError(await project(t, t.bob, { messages: "30d" }), 403, "scope.forbidden");
  expect((await ok(project(t, t.alex, { messages: "30d" }))).messages).toBe("30d");
  await expectError(await project(t, t.alex, { messages: "soon" }), 400, "request.invalid");
});

test("bad lifetimes and other scripts are refused, not a crash", async () => {
  const t = await team();
  for (const bad of ["forever", "1w", "x"]) {
    await expectError(
      await t.send(t.alex, { chat: "#ops", body: "x", ttl: bad }),
      400,
      "request.invalid",
    );
  }
  for (const bad of ["1日", "é", "30м"]) {
    await expectError(
      await t.send(t.alex, { chat: "#ops", body: "x", ttl: bad }),
      400,
      "request.invalid",
    );
    await expectError(await set(t, t.alex, "#ops", { messages: bad }), 400, "request.invalid");
  }
});

test("updates change only their fields, and admins manage groups they aren't in", async () => {
  const t = await team();
  await ok(project(t, t.alex, { messages: "30d" }));
  // The other field kept.
  expect(await ok(project(t, t.alex, { attachments: "7d" }))).toEqual({
    messages: "30d",
    attachments: "7d",
  });
  // carol, a project admin (no auditor) outside #ci, manages its retention.
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/groups", t.alex, { name: "ci", members: ["@bob"] }),
  );
  await ok(call(t.srv, "PATCH", "/v1/projects/shop/members/carol", t.alex, { role: "admin" }));
  expect(((await ok(set(t, t.carol, "#ci", { messages: "1d" }))).effective as Json).messages).toBe(
    "1d",
  );
  // Kept.
  expect(((await ok(set(t, t.carol, "#ci", { attachments: "1d" }))).own as Json).messages).toBe(
    "1d",
  );
  // will_remove counts what is gone by ttl too, pinned or not.
  const m = await t.sent(t.bob, { chat: "#ci", body: "short", ttl: "30m" });
  await ok(call(t.srv, "PUT", `${path(m)}/pin`, t.bob));
  t.srv.clock.advance(31 * 60_000);
  expect((await ok(t.get(t.carol, "/v1/projects/shop/chats/%23ci/retention"))).will_remove).toBe(1);
});

test("a lowered project cap does not block an unrelated chat change", async () => {
  const t = await team();
  await ok(set(t, t.alex, "#ops", { attachments: "30d" }));
  await ok(project(t, t.alex, { attachments: "7d" }));
  const v = await ok(set(t, t.alex, "#ops", { messages: "14d" }));
  expect((v.own as Json).messages).toBe("14d");
  // The shorter wins.
  expect((v.effective as Json).attachments).toBe("7d");
  // Supplying the too-long value itself is still refused.
  await expectError(await set(t, t.alex, "#ops", { attachments: "30d" }), 403, "scope.forbidden");
});

test("an expired message keeps no refs", async () => {
  const t = await team();
  await ok(set(t, t.alex, "#ops", { messages: "1d" }));
  const secret = [{ type: "url", url: "https://ci.example/run?token=s3cret" }];
  const m = await t.sent(t.bob, { chat: "#ops", body: "the run", refs: secret });
  const id = String((m.message as Json).id);
  expect((await ok(t.get(t.carol, path(m)))).refs).toEqual(secret);
  t.srv.clock.advance(DAY + 1);
  const check = async () => {
    const v = await ok(t.get(t.carol, path(m)));
    expect(typeof v.deleted).toBe("object");
    expect(v.deleted).not.toBeNull();
    expect([v.body, v.refs]).toEqual([null, []]);
    const th = await ok(t.get(t.carol, `/v1/projects/shop/threads/${id}`));
    expect((th.items?.[0] as Json).refs).toEqual([]);
    const c = await ok(t.get(t.carol, "/v1/projects/shop/chats/%23ops/messages"));
    const it = c.items?.find((x) => x.id === id);
    if (it !== undefined) expect(it.refs).toEqual([]);
  };
  // Before the cleanup, and after it.
  await check();
  expect(cleanup(t)).toBeGreaterThanOrEqual(1);
  await check();
  // Cleared in the store.
  expect(message(getProjectDb(t.srv.state.projects, t.pid), id)?.refs).toBeNull();
});

test("a pinned message outlives retention, but not its own ttl", async () => {
  const t = await team();
  const pinned = await t.sent(t.bob, { chat: "#ops", body: "@alex pinned work" });
  const short = await t.sent(t.bob, { chat: "#ops", body: "@alex pinned short", ttl: "1h" });
  for (const m of [pinned, short]) await ok(call(t.srv, "PUT", `${path(m)}/pin`, t.alex));
  await ok(project(t, t.alex, { messages: "1d" }));
  t.srv.clock.advance(2 * DAY);
  // GET message and the chat list agree: the pinned one is live, the pinned one past its own ttl is not.
  const p = await ok(t.get(t.alex, path(pinned)));
  expect(typeof p.body).toBe("string");
  expect(p.deleted).toBeNull();
  const s = await ok(t.get(t.alex, path(short)));
  expect(s.body).toBeNull();
  expect(s.deleted).not.toBeNull();
  const items = (await ok(t.get(t.alex, "/v1/projects/shop/chats"))).items ?? [];
  const ops = items.find((i) => i.ref === "#ops") as Json;
  expect((ops.last as Json).preview).toBe("@alex pinned work");
  expect(ops.for_you).toBe(1);
});
