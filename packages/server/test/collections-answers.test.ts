/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What counts as an answer to a collecting question, and how every reader
// sees it (hitmeup-server tests/collections_answers.rs): the `answer` of a
// message view (GET, thread, stream), late or not; a reply to the digest is
// ordinary discussion; the close follows retention without the cleanup.

import { expect, test } from "bun:test";
import { closeDue } from "../src/routes/collections.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";
import { connect, recv, subscribe } from "./ws.ts";

const MIN = 60_000;
const close = (t: Team) =>
  closeDue(t.srv.db, t.srv.state.projects, t.srv.state.hub, t.srv.clock.nowMs(), 1000);
const id = (v: Json) => String((v.message as Json).id);
const message = (t: Team, token: string, mid: string) =>
  ok(t.get(token, `/v1/projects/shop/messages/${mid}`));
const col = (t: Team, q: string) => ok(t.get(t.carol, `/v1/projects/shop/collections/${q}`));

test("every reader sees an answer and whether it was late", async () => {
  const t = await team();
  const alex = await connect(t.srv, t.alex);
  await subscribe(alex, ["chat:shop/#ops"]);
  const q = id(await t.sent(t.carol, { chat: "#ops", body: "@bob is 812 green?", collect: "2m" }));
  const c = (await col(t, q)).id;
  const onTime = id(await t.sent(t.bob, { chat: "#ops", body: "yes", reply_to: q }));
  t.srv.clock.advance(2 * MIN + 1);
  const late = id(await t.sent(t.bob, { chat: "#ops", body: "and 813 too", reply_to: q }));
  // A reply by someone who isn't a respondent is no answer.
  const other = id(await t.sent(t.alex, { chat: "#ops", body: "noted", reply_to: q }));
  const want = (l: boolean) => ({ collection: c, late: l });
  // GET.
  expect((await message(t, t.alex, onTime)).answer).toEqual(want(false));
  expect((await message(t, t.alex, late)).answer).toEqual(want(true));
  expect((await message(t, t.alex, other)).answer ?? null).toBeNull();
  expect((await message(t, t.alex, q)).answer ?? null).toBeNull();
  // The thread.
  const th = await ok(t.get(t.alex, `/v1/projects/shop/threads/${q}`));
  const byId = (mid: string) => (th.items as Json[]).find((m) => m.id === mid)?.answer;
  expect([byId(late), byId(onTime)]).toEqual([want(true), want(false)]);
  // The stream: question, answer, late answer, other.
  const frames = [await recv(alex), await recv(alex), await recv(alex), await recv(alex)];
  const answers = frames.map((f) => (f.data as Json).answer ?? null);
  expect(answers).toEqual([null, want(false), want(true), null]);
  alex.socket.close();
  // After the close it stays late.
  expect(close(t)).toBe(1);
  expect((await message(t, t.alex, late)).answer).toEqual(want(true));
});

test("a reply to the digest is discussion, not an answer", async () => {
  const t = await team();
  const q = id(await t.sent(t.carol, { chat: "#ops", body: "@bob is 812 green?", collect: "2m" }));
  t.srv.clock.advance(2 * MIN + 1);
  expect(close(t)).toBe(1);
  const digest = String((await col(t, q)).digest_id);
  // bob (a respondent) replies to the digest: carol is woken as for any reply; no answer.
  const r = await t.sent(t.bob, {
    chat: "#ops",
    body: "@carol it was green, sorry",
    reply_to: digest,
  });
  expect([r.answer ?? null, (r.message as Json).answer ?? null]).toEqual([null, null]);
  expect((r.notified as Json[]).map((n) => n.name)).toEqual(["carol"]);
  const it = (await t.inbox(t.carol, "")).find((d) => (d.message as Json).id === id(r));
  expect(it?.attention).toBe("wake");
});

test("the close follows retention without the cleanup", async () => {
  const t = await team();
  const ask = async (body: string) =>
    id(await t.sent(t.carol, { chat: "#ops", body, collect: "2m" }));
  const gone = await ask("@bob is 812 green?");
  const kept = await ask("@bob is 813 green?");
  await t.sent(t.bob, { chat: "#ops", body: "yes", reply_to: gone });
  await t.sent(t.bob, { chat: "#ops", body: "yes", reply_to: kept });
  // `kept` is pinned (retention spares it); its answer is not.
  await ok(call(t.srv, "PUT", `/v1/projects/shop/messages/${kept}/pin`, t.carol));
  await ok(
    call(t.srv, "PUT", "/v1/projects/shop/chats/%23ops/retention", t.alex, { messages: "1h" }),
  );
  t.srv.clock.advance(2 * 60 * MIN);
  expect(close(t)).toBe(2);
  const g = await col(t, gone);
  expect(g.digest_id ?? null).toBeNull();
  expect(((g.respondents as Json[])[0] as Json).outcome).toBe("cancelled");
  const k = await col(t, kept);
  expect(typeof k.digest_id).toBe("string");
  expect((k.summary as Json).answered).toBe(0);
});
