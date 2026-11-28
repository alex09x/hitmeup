/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `ask --collect` (hitmeup-server tests/collections.rs) with people as the
// respondents; the cases with agents and their sessions come with agent
// sign-in.

import { expect, test } from "bun:test";
import { newHub } from "../src/hub.ts";
import { closeDue } from "../src/routes/collections.ts";
import { agent, token } from "./agent.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

/** Five agents of alex in `#ask`, each signed in: their tokens. */
async function five(t: Team): Promise<string[]> {
  const tokens: string[] = [];
  for (let i = 1; i <= 5; i++) tokens.push(await token(t.srv, await agent(t, t.alex, `a${i}`, i)));
  const members = [1, 2, 3, 4, 5].map((i) => `@a${i}`);
  await ok(call(t.srv, "POST", "/v1/projects/shop/groups", t.alex, { name: "ask", members }));
  return tokens;
}

test("five agents, one digest", async () => {
  const t = await team();
  const a = await five(t);
  const sent = await t.sent(t.alex, {
    chat: "#ask",
    body: "@a1 @a2 @a3 @a4 @a5 is your build green?",
    collect: "2m",
  });
  const q = String((sent.message as Json).id);
  const reply = (tok: string, body: string) => t.sent(tok, { chat: "#ask", body, reply_to: q });
  await reply(a[0] ?? "", "yes");
  await reply(a[0] ?? "", "yes, 811 too");
  await reply(a[1] ?? "", "no: lint");
  await reply(a[2] ?? "", "yes");
  // a4 reads the question and stays quiet; a5 is paused before the close.
  await ok(call(t.srv, "POST", `/v1/projects/shop/deliveries/${q}/read`, a[3] ?? ""));
  await ok(call(t.srv, "POST", "/v1/projects/shop/agents/a5/pause", t.alex));
  t.srv.clock.advance(2 * MIN + 1);
  const late = await reply(a[3] ?? "", "sorry, late");
  expect((late.answer as Json).late).toBe(true);
  expect(close(t)).toBe(1);
  const done = await ok(t.get(t.alex, `/v1/projects/shop/collections/${q}`));
  expect(done.summary).toEqual({ answered: 3, no_answer: 1, unseen: 0, not_delivered: 1 });
  const by = (done.respondents as Json[])
    .map((r) => [String((r.principal as Json).name), String(r.outcome)])
    .sort();
  expect(by).toEqual([
    ["a1", "answered"],
    ["a2", "answered"],
    ["a3", "answered"],
    ["a4", "no_answer"],
    ["a5", "not_delivered"],
  ]);
  const inbox = await t.inbox(t.alex, "");
  const digest = inbox.find((d) => d.reason === "digest")?.message as Json;
  expect(digest.body).toBe("3 answered, 1 no answer, 0 unseen, 1 not delivered.");
  // Other members read the result too.
  await ok(t.get(a[3] ?? "", `/v1/projects/shop/collections/${q}`));
});

const MIN = 60_000;

const close = (t: Team) =>
  closeDue(t.srv.db, t.srv.state.projects, newHub(), t.srv.clock.nowMs(), 1000);

test("two people, one digest", async () => {
  const t = await team();
  const sent = await t.sent(t.alex, {
    chat: "#ops",
    body: "@bob @carol is your build green?",
    collect: "2m",
  });
  expect(typeof (sent.collect as Json).closes_at).toBe("string");
  const q = String((sent.message as Json).id);
  await t.sent(t.bob, { chat: "#ops", body: "yes", reply_to: q });
  await t.sent(t.bob, { chat: "#ops", body: "yes, 811 too", reply_to: q });
  // carol reads the question and stays quiet.
  await ok(call(t.srv, "POST", `/v1/projects/shop/deliveries/${q}/read`, t.carol));
  const path = `/v1/projects/shop/collections/${q}`;
  const open = await ok(t.get(t.alex, path));
  expect([open.closed_at, open.summary]).toEqual([null, null]);
  // Not due yet.
  expect(close(t)).toBe(0);
  t.srv.clock.advance(2 * MIN + 1);
  // A reply after closes_at is in the thread but not in the result.
  const late = await t.sent(t.carol, { chat: "#ops", body: "sorry, late", reply_to: q });
  expect((late.answer as Json).late).toBe(true);
  expect(close(t)).toBe(1);
  // Closes once.
  expect(close(t)).toBe(0);
  const done = await ok(t.get(t.alex, path));
  expect(done.summary).toEqual({ answered: 1, no_answer: 1, unseen: 0, not_delivered: 0 });
  const by = (done.respondents as Json[])
    .map((r) => [String((r.principal as Json).name), String(r.outcome)])
    .sort();
  expect(by).toEqual([
    ["bob", "answered"],
    ["carol", "no_answer"],
  ]);
  const bob = (done.respondents as Json[]).find(
    (r) => (r.principal as Json).name === "bob",
  ) as Json;
  // The latest answer.
  expect((bob.answer as Json).body).toBe("yes, 811 too");
  // The digest: one item in alex's inbox, in the question's thread.
  const inbox = await t.inbox(t.alex, "");
  const digests = inbox.filter((d) => d.reason === "digest");
  expect(digests.length).toBe(1);
  const m = digests[0]?.message as Json;
  expect(m.body).toBe("1 answered, 1 no answer, 0 unseen, 0 not delivered.");
  expect(m.reply_to).toBe(q);
  expect(done.digest_id).toBe(m.id);
  // Answers never woke alex, on time or late: the digest is the one wake.
  expect(inbox.filter((d) => d.attention === "wake").length).toBe(1);
  expect(inbox.filter((d) => d.reason === "late_answer").length).toBe(1);
  // The digest is the server's: not editable; it is also a results handle.
  await expectError(
    await call(t.srv, "PATCH", `/v1/projects/shop/messages/${String(m.id)}`, t.alex, {
      body: "all green!",
    }),
    403,
    "scope.forbidden",
  );
  expect((await ok(t.get(t.alex, `/v1/projects/shop/collections/${String(m.id)}`))).id).toBe(
    done.id,
  );
  // Pages of respondents.
  const p1 = await ok(t.get(t.alex, `${path}?limit=1`));
  expect((p1.respondents as Json[]).length).toBe(1);
  const p2 = await ok(t.get(t.alex, `${path}?limit=10&after=${String(p1.next)}`));
  expect((p2.respondents as Json[]).length).toBe(1);
  expect(p2.next).toBeNull();
  // Other members read the result too; outsiders don't see it exists.
  await ok(t.get(t.carol, path));
  await expectError(await t.get(t.dave, path), 404, "address.not_found");
});

test("a collect needs a window of a day or less and someone to wake", async () => {
  const t = await team();
  for (const bad of ["2d", "soon", 5]) {
    await expectError(
      await t.send(t.alex, { chat: "#ops", body: "@bob ok?", collect: bad }),
      400,
      "request.invalid",
    );
  }
  // Nobody is woken: nobody would answer.
  await expectError(
    await t.send(t.alex, { chat: "#ops", body: "anyone?", collect: "5m" }),
    400,
    "request.invalid",
  );
  // Nobody fakes a digest.
  await expectError(
    await t.send(t.alex, { chat: "#ops", body: "x", kind: "digest" }),
    400,
    "request.invalid",
  );
});

test("a proposal nobody made is not found", async () => {
  const t = await team();
  await expectError(
    await t.get(t.alex, "/v1/projects/shop/proposals/01HZZZZZZZZZZZZZZZZZZZZZZZ"),
    404,
    "address.not_found",
  );
});
