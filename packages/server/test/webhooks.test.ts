/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Outbound webhooks against a real receiver (hitmeup-server
// tests/webhooks.rs and the unit tests of webhooks.rs and webhook_send.rs):
// admins only, only the chosen group, only what was posted after the webhook
// was made, in order, signed, retried without skipping, silent once deleted,
// and a slow receiver never delays another webhook.

import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { deliverDue } from "../src/webhooks/deliver.ts";
import { MAX_BACKOFF_MS, retryAfter, signature } from "../src/webhooks/send.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok } from "./team.ts";
import { create, gate, hooks, hookTeam, PATH, pass, receiver, until } from "./webhook-support.ts";

test("the signature is HMAC-SHA256 over <timestamp>.<body>", () => {
  // RFC 4231 case 2, through the same HMAC.
  expect(createHmac("sha256", "Jefe").update("what do ya want for nothing?").digest("hex")).toBe(
    "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
  );
  const mac = createHmac("sha256", "s").update("7.{}").digest("hex");
  expect(signature("s", 7, "{}")).toBe(`v1=${mac}`);
  expect(signature("s", 7, "{}")).not.toBe(signature("s", 8, "{}"));
});

test("Retry-After takes seconds and all three date forms", () => {
  // 1994-11-06T08:49:37Z
  const at = 784_111_777_000;
  expect(retryAfter("120", 0)).toBe(120_000);
  expect(retryAfter(" 0 ", 0)).toBe(0);
  expect(retryAfter("-5", 0)).toBe(0);
  expect(retryAfter("99999999", 0)).toBe(MAX_BACKOFF_MS);
  for (const form of [
    "Sun, 06 Nov 1994 08:49:37 GMT",
    "Sunday, 06-Nov-94 08:49:37 GMT",
    "Sun Nov  6 08:49:37 1994",
  ]) {
    expect([form, retryAfter(form, at - 30_000)]).toEqual([form, 30_000]);
    expect([form, retryAfter(form, at + 5_000)]).toEqual([form, 0]);
  }
  expect(retryAfter("soon", 0)).toBeNull();
});

test("webhooks deliver in order, signed, and retry without skipping", async () => {
  const t = await hookTeam();
  let status = 500;
  const r = receiver(() => status);
  const make = (token: string, body: unknown) => call(t.srv, "POST", PATH, token, body);
  // Admins only; a group; an http(s) URL.
  await expectError(
    await make(t.bob, { name: "ci", url: r.url, chat: "#ops" }),
    403,
    "scope.forbidden",
  );
  await expectError(
    await make(t.alex, { name: "ci", url: "ftp://x", chat: "#ops" }),
    400,
    "request.invalid",
  );
  await expectError(
    await make(t.alex, { name: "ci", url: r.url, chat: "dm:@bob" }),
    400,
    "request.invalid",
  );
  await expectError(
    await make(t.alex, { name: "ci", url: r.url, chat: "#nope" }),
    404,
    "address.not_found",
  );
  // What was posted before the webhook existed is not sent.
  await t.sent(t.alex, { chat: "#ops", body: "before" });
  const w = await create(t, t.alex, r.url);
  const secret = String(w.secret);
  expect((await hooks(t))[0]?.secret).toBeUndefined();
  // Only #ops goes out; the receiver fails first.
  await t.sent(t.alex, { chat: "#*", body: "elsewhere" });
  await t.sent(t.alex, { chat: "#ops", body: "deploy 1" });
  await pass(t);
  const failing = (await hooks(t))[0];
  expect([failing?.failing, failing?.delivered, failing?.last_error]).toEqual([
    true,
    0,
    "the webhook answered 500 Internal Server Error",
  ]);
  // Not due yet: nothing is sent before the backoff.
  await pass(t);
  expect(r.seen.length).toBe(1);
  // The receiver recovers; after the backoff the same event goes first.
  status = 204;
  await t.sent(t.alex, { chat: "#ops", body: "deploy 2" });
  t.srv.clock.advance(5_000);
  await pass(t);
  const bodies = r.seen.map((s) => (JSON.parse(s.body) as { message: Json }).message.body);
  expect(bodies).toEqual(["deploy 1", "deploy 1", "deploy 2"]);
  // Every delivery is signed with the secret over "<timestamp>.<body>".
  for (const s of r.seen) {
    const ts = Number(s.headers["hmu-timestamp"]);
    expect(s.headers["hmu-signature"]).toBe(signature(secret, ts, s.body));
    expect([s.headers["hmu-event"], s.headers["hmu-webhook-id"]]).toEqual([
      "message.created",
      String(w.id),
    ]);
  }
  const v = JSON.parse(r.seen.at(-1)?.body ?? "{}") as { chat: Json; message: { from: Json } };
  expect([v.chat.name, v.message.from.name, v.message.from.kind]).toEqual(["ops", "alex", "human"]);
  expect((await hooks(t))[0]?.delivered).toBe(2);
  // Deleted: silent.
  expect((await ok(call(t.srv, "DELETE", `${PATH}/${String(w.id)}`, t.alex))).deleted).toBe(w.id);
  const n = r.seen.length;
  await t.sent(t.alex, { chat: "#ops", body: "after delete" });
  await pass(t);
  expect(r.seen.length).toBe(n);
  r.stop();
});

test("a slow receiver does not delay other webhooks", async () => {
  const t = await hookTeam();
  const hold = gate();
  const slow = receiver(() => 204, hold.wait);
  const fast = receiver(() => 204);
  // The slow one first: a sequential loop would serve it first.
  await create(t, t.alex, slow.url, "slow");
  await create(t, t.alex, fast.url, "fast");
  await t.sent(t.alex, { chat: "#ops", body: "deploy" });
  expect(deliverDue(t.srv.state)).toBe(2);
  await until(() => fast.seen.length === 1, "the fast webhook");
  // Its next message is not held behind the slow one's run either.
  await t.sent(t.alex, { chat: "#ops", body: "deploy 2" });
  await until(async () => {
    deliverDue(t.srv.state);
    return fast.seen.length === 2;
  }, "the fast webhook's second delivery");
  expect(slow.seen.length).toBe(1);
  hold.open();
  slow.stop();
  fast.stop();
});
