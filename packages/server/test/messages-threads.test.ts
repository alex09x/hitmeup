/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Replies, threads and the loop guard (hitmeup-server
// tests/messages_threads.rs): humans never grow the hop count, and a hidden
// parent never shapes a reply.

import { expect, test } from "bun:test";
import { ulid } from "@hitmeup/proto";
import { sendMessage } from "@hitmeup/store/src/project/messages.ts";
import { getProjectDb } from "../src/projects.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, team } from "./team.ts";

const msg = (v: Json) => v.message as Json;
const firstNotified = (v: Json) => (v.notified as Json[])[0] ?? {};

test("human conversations never hit the loop guard", async () => {
  const t = await team();
  const rootId = String(
    msg(await t.sent(t.alex, { chat: "#ops", body: "who owns the cache?" })).id,
  );
  const r = await t.sent(t.carol, { chat: "#ops", body: "me", reply_to: rootId });
  expect([firstNotified(r).name, firstNotified(r).reason, msg(r).thread]).toEqual([
    "alex",
    "reply",
    rootId,
  ]);
  let last = String(msg(r).id);
  for (let i = 0; i < 12; i++) {
    const who = i % 2 === 0 ? t.bob : t.carol;
    const v = await t.sent(who, { chat: "#ops", body: "re", reply_to: last });
    // A human starts the causal chain at 0.
    expect(msg(v).hops).toBe(0);
    last = String(msg(v).id);
  }
  const thread = await ok(t.get(t.bob, `/v1/projects/shop/threads/${rootId}`));
  expect((thread.items as Json[]).length).toBe(14);
  // A reply must be in the same chat.
  await expectError(
    await t.send(t.alex, { chat: "#*", body: "x", reply_to: rootId }),
    404,
    "address.not_found",
  );
});

test("a human reply resets an agent chain", async () => {
  const t = await team();
  const bot = t.srv.addAgent(t.pid, "ci-bot", "agent");
  await t.join("ops", "ci-bot", "member");
  const ops = await ok(t.get(t.alex, "/v1/projects/shop/groups/ops"));
  // An agent message deep in a chain, written in the store.
  const id = ulid();
  sendMessage(
    getProjectDb(t.srv.state.projects, t.pid),
    {
      id,
      chat_kind: "group",
      chat_id: String(ops.id),
      thread_id: id,
      reply_to: null,
      sender_id: bot,
      kind: "text",
      body: "retrying",
      selectors: "{}",
      refs: null,
      hops: 8,
      priority: "normal",
      deliver_by: null,
      created_at: t.srv.clock.nowMs(),
      session_id: null,
      attachments: [],
      expires_at: null,
      collect_until: null,
      remote_targets: [],
      directory: null,
      authority: null,
    },
    [],
    [],
  );
  const v = await t.sent(t.bob, { chat: "#ops", body: "stop", reply_to: id });
  expect([msg(v).hops, firstNotified(v).name]).toEqual([0, "ci-bot"]);
});

test("a hidden parent is not found", async () => {
  const t = await team();
  const sid = msg(await t.sent(t.alex, { chat: "#ops", body: "internal %developer" })).id;
  // dave can't read #ops: the parent doesn't exist for him.
  await expectError(
    await t.send(t.dave, { chat: "#*", body: "x", reply_to: sid }),
    404,
    "address.not_found",
  );
  // A from_join member can't reply to what preceded the join.
  await t.sent(t.alex, { chat: "#*", body: "noop" });
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/groups", t.alex, {
      name: "sec",
      history: "from_join",
      members: ["@bob"],
    }),
  );
  const eid = msg(await t.sent(t.alex, { chat: "#sec", body: "before dave" })).id;
  await t.join("sec", "dave", "member");
  await expectError(
    await t.send(t.dave, { chat: "#sec", body: "re", reply_to: eid }),
    404,
    "address.not_found",
  );
  // bob was there: his reply works and wakes alex.
  expect(firstNotified(await t.sent(t.bob, { chat: "#sec", body: "re", reply_to: eid })).name).toBe(
    "alex",
  );
});
