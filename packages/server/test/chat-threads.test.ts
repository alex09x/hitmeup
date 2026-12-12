/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Thread summaries of chat pages (hitmeup-server tests/chat_threads.rs):
// history floors hide roots and parent requests; a deleted root leaves no
// stale preview; Board events are neither unread nor authored replies; and
// summaries are exact across pages and match thread reads.

import { expect, test } from "bun:test";
import { building, post, reqMove, send, site } from "./board.ts";
import { webProfile } from "./runs.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const chat = async (t: Team, who: string, name: string) =>
  ((await ok(t.get(who, "/v1/projects/shop/chats"))).items as Json[]).find(
    (c) => c.name === name,
  ) as Json;
const summaries = (page: Json) => page.thread_summaries as Record<string, Json | undefined>;
const items = (page: Json) => page.items as Json[];

test("history floors hide roots and parent requests", async () => {
  const t = await team();
  await webProfile(t);
  await ok(post(t, t.alex, "/groups", { name: "fj", history: "from_join", members: ["@bob"] }));
  const root = String(
    ((await t.sent(t.alex, { chat: "#fj", body: "old root" })).message as Json).id,
  );
  const request = await ok(
    post(t, t.alex, "/requests", { chat: "#fj", title: "Secret request", code: "secret" }),
  );
  await ok(reqMove(t, t.alex, "secret", "shaping"));
  await t.join("fj", "carol", "member");
  await t.sent(t.alex, { chat: "#fj", body: "visible reply", reply_to: root });
  const ticket = await ok(
    post(t, t.alex, "/requests/secret/tickets", { title: "Hidden later ticket" }),
  );
  const hidden = String(ticket.thread_id);
  await ok(send(t, "PUT", t.alex, `/messages/${hidden}/pin`, {}));
  expect((await ok(t.get(t.carol, "/v1/projects/shop/chats/%23fj/pins"))).items).toEqual([]);
  const one = await ok(t.get(t.carol, "/v1/projects/shop/chats/%23fj/messages?limit=1"));
  expect(items(one)[0]?.body).toBe("visible reply");
  expect(one.next).toBe(String(items(one)[0]?.seq));
  const page = await ok(t.get(t.carol, "/v1/projects/shop/chats/%23fj/messages"));
  expect([summaries(page)[root]?.root, summaries(page)[root]?.replies]).toEqual([null, 1]);
  expect(summaries(page)[hidden]).toBeUndefined();
  const text = JSON.stringify(page);
  expect(text).not.toContain("Secret request");
  expect(text).not.toContain(hidden);
  expect(text).not.toContain(String(request.thread_id));
  expect((await t.get(t.carol, `/v1/projects/shop/threads/${hidden}`)).status).toBe(404);
  let fj = await chat(t, t.carol, "fj");
  expect((fj.last as Json).preview).toBe("visible reply");
  const scope = fj.read_scope;
  await ok(send(t, "DELETE", t.alex, "/groups/fj/members/carol", {}));
  await t.join("fj", "carol", "reader");
  fj = await chat(t, t.carol, "fj");
  expect(fj.read_scope).not.toEqual(scope);
  expect((fj.read_scope as Json).post).toBe(false);
});

test("deleted roots have no stale preview and event-like text is a reply", async () => {
  const t = await team();
  const root = String(
    ((await t.sent(t.alex, { chat: "#ops", body: "deleted secret" })).message as Json).id,
  );
  await t.sent(t.carol, {
    chat: "#ops",
    body: "Request site: looks like Board text",
    reply_to: root,
  });
  await ok(call(t.srv, "DELETE", `/v1/projects/shop/messages/${root}`, t.alex));
  const page = await ok(t.get(t.bob, "/v1/projects/shop/chats/%23ops/messages?limit=1"));
  expect([summaries(page)[root]?.root, summaries(page)[root]?.replies]).toEqual([null, 1]);
  const first = items(page)[0] as Json;
  expect([first.work_event, (first.my_delivery as Json).unread]).toEqual([false, true]);
  expect(JSON.stringify(page)).not.toContain("deleted secret");
});

test("board events are not unread or authored replies", async () => {
  const t = await team();
  const r = await site(t);
  await building(t);
  const root = String(r.thread_id);
  const thread = await ok(t.get(t.bob, `/v1/projects/shop/threads/${root}`));
  const s = thread.thread_summary as Json;
  expect([s.replies, s.updates, (s.work as Json).code]).toEqual([0, 3, "site"]);
  const first = items(thread)[0] as Json;
  expect([first.work_event, (first.my_delivery as Json).unread]).toEqual([true, false]);
  expect((await chat(t, t.bob, "ops")).unread).toBe(0);
  expect((await t.get(t.dave, `/v1/projects/shop/threads/${root}`)).status).toBe(404);
});

test("summaries are exact across pages and match thread reads", async () => {
  const t = await team();
  const root = String(((await t.sent(t.alex, { chat: "#ops", body: "root" })).message as Json).id);
  for (let i = 0; i < 3; i++)
    await t.sent(t.carol, { chat: "#ops", body: "reply", reply_to: root });
  const page = await ok(t.get(t.bob, "/v1/projects/shop/chats/%23ops/messages?limit=1"));
  const summary = summaries(page)[root] as Json;
  expect([summary.root_id, (summary.root as Json).body, summary.replies, summary.updates]).toEqual([
    root,
    "root",
    3,
    3,
  ]);
  expect(typeof summary.last_at).toBe("string");
  expect(items(page)[0]?.work_event).toBe(false);
  const thread = await ok(t.get(t.bob, `/v1/projects/shop/threads/${root}`));
  expect(thread.thread_summary).toEqual(summary);
  const page2 = await ok(
    t.get(t.bob, `/v1/projects/shop/chats/%23ops/messages?limit=1&before=${page.next}`),
  );
  expect(summaries(page2)[root]).toEqual(summary);
  const scope = (await chat(t, t.bob, "ops")).read_scope as Json;
  expect([scope.read, Number.isInteger(scope.floor), typeof scope.post]).toEqual([
    true,
    true,
    "boolean",
  ]);
});
