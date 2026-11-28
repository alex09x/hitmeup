/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Webhook states, scheduling and grants (hitmeup-server
// tests/webhooks_states.rs and webhooks_grants.rs): internal targets refused,
// a redirect or 401 pauses until resumed, a permanent 4xx stops, failing past
// the horizon stops before another attempt, idle webhooks never hold a
// worker, and the creator's grant is checked before every handoff.

import { expect, test } from "bun:test";
import { principal } from "@hitmeup/store/src/project/principals.ts";
import { webhook, webhookAdvance } from "@hitmeup/store/src/project/webhooks.ts";
import { disableAccount } from "@hitmeup/store/src/server/accounts.ts";
import { getProjectDb } from "../src/projects.ts";
import { deliverDue, HORIZON_MS, settled } from "../src/webhooks/deliver.ts";
import { expectError } from "./support.ts";
import { call, ok } from "./team.ts";
import { create, gate, hookTeam, PATH, pass, receiver, stateOf, until } from "./webhook-support.ts";

test("internal targets are refused unless the server opens them", async () => {
  const t = await hookTeam();
  for (const url of [
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.1/hook",
    "http://172.16.0.1/hook",
    "http://[::1]:9/hook",
    "http://[::ffff:169.254.169.254]/x",
    "http://user:pw@127.0.0.1:9/",
  ]) {
    const r = await call(t.srv, "POST", PATH, t.alex, { name: "x", url, chat: "#ops" });
    await expectError(r, 400, "request.invalid");
  }
  // The test server's owner opened loopback IPv4 only.
  const r = receiver(() => 204);
  await create(t, t.alex, r.url, "ok");
  r.stop();
});

test("a redirect pauses until resumed and a permanent refusal stops", async () => {
  const t = await hookTeam();
  let status = 302;
  const r = receiver(() => status);
  const id = String((await create(t, t.alex, r.url)).id);
  await t.sent(t.alex, { chat: "#ops", body: "one" });
  await pass(t);
  let w = await stateOf(t, id);
  expect(w.state).toBe("paused");
  expect(String(w.last_error)).toContain("302");
  const tries = r.seen.length;
  t.srv.clock.advance(3_600_000);
  await pass(t);
  // Paused: no more attempts, no redirect followed.
  expect(r.seen.length).toBe(tries);
  // Resumed, the receiver now refuses for good (404): stopped.
  status = 404;
  const resume = () => ok(call(t.srv, "POST", `${PATH}/${id}/resume`, t.alex));
  expect((await resume()).state).toBe("active");
  await pass(t);
  w = await stateOf(t, id);
  expect([w.state, String(w.last_error).includes("permanent refusal")]).toEqual(["dead", true]);
  // Fixed and resumed: the same event goes out, nothing skipped.
  status = 204;
  await resume();
  await pass(t);
  expect((await stateOf(t, id)).delivered).toBe(1);
  await expectError(
    await call(t.srv, "POST", `${PATH}/nope/resume`, t.alex),
    404,
    "address.not_found",
  );
  r.stop();
});

test("past the horizon a recovered receiver gets nothing more", async () => {
  const t = await hookTeam();
  let status = 503;
  const r = receiver(() => status);
  const id = String((await create(t, t.alex, r.url)).id);
  await t.sent(t.alex, { chat: "#ops", body: "one" });
  await pass(t);
  expect((await stateOf(t, id)).failing).toBe(true);
  const tries = r.seen.length;
  status = 204;
  t.srv.clock.advance(HORIZON_MS + 1);
  await pass(t);
  const w = await stateOf(t, id);
  expect([w.state, w.delivered, String(w.last_error).includes("24 hours")]).toEqual([
    "dead",
    0,
    true,
  ]);
  expect(r.seen.length).toBe(tries);
  r.stop();
});

test("failing past the horizon stops the webhook", async () => {
  const t = await hookTeam();
  const r = receiver(() => 503);
  const id = String((await create(t, t.alex, r.url)).id);
  await t.sent(t.alex, { chat: "#ops", body: "one" });
  await pass(t);
  let w = await stateOf(t, id);
  expect([w.state, w.failing, w.attempts]).toEqual(["active", true, 1]);
  expect(w.next_attempt_at).not.toBeNull();
  t.srv.clock.advance(HORIZON_MS + 1);
  await pass(t);
  w = await stateOf(t, id);
  expect([w.state, String(w.last_error)]).toEqual([
    "dead",
    "the webhook answered 503 Service Unavailable; failing for more than 24 hours, stopped",
  ]);
  r.stop();
});

test("idle webhooks never starve the one with work", async () => {
  const t = await hookTeam();
  await t.sent(t.alex, { chat: "#ops", body: "for the last one" });
  const idle = receiver(() => 204);
  for (let i = 0; i < 32; i++) await create(t, t.alex, idle.url);
  const busy = receiver(() => 204);
  const last = String((await create(t, t.alex, busy.url)).id);
  // All 33 start at the end of the log (idle); the last one is moved back so the message is its work.
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const w = webhook(db, last);
  expect(w !== null && webhookAdvance(db, last, w.cursor, 0, false)).toBe(true);
  expect(deliverDue(t.srv.state)).toBe(1);
  await settled(t.srv.state);
  expect([(await stateOf(t, last)).delivered, busy.seen.length, idle.seen.length]).toEqual([
    1, 1, 0,
  ]);
  idle.stop();
  busy.stop();
});

test("a demotion during a blocked request stops the next payload", async () => {
  const t = await hookTeam();
  await ok(call(t.srv, "PATCH", "/v1/projects/shop/members/bob", t.alex, { role: "admin" }));
  const hold = gate();
  const r = receiver(() => 204, hold.wait);
  const id = String((await create(t, t.bob, r.url)).id);
  await t.sent(t.alex, { chat: "#ops", body: "one" });
  await t.sent(t.alex, { chat: "#ops", body: "two" });
  deliverDue(t.srv.state);
  await until(() => r.seen.length === 1, "the first request");
  await ok(call(t.srv, "PATCH", "/v1/projects/shop/members/bob", t.alex, { role: "member" }));
  // The blocked request ends only now, after the demotion.
  hold.open();
  await settled(t.srv.state);
  const w = await stateOf(t, id);
  expect([w.state, w.delivered, String(w.last_error).includes("no longer")]).toEqual([
    "paused",
    1,
    true,
  ]);
  await pass(t);
  expect(r.seen.length).toBe(1);
  r.stop();
});

test("a disabled creator account stops the next payload", async () => {
  const t = await hookTeam();
  const hold = gate();
  const r = receiver(() => 204, hold.wait);
  const id = String((await create(t, t.alex, r.url)).id);
  await t.sent(t.bob, { chat: "#ops", body: "one" });
  await t.sent(t.bob, { chat: "#ops", body: "two" });
  deliverDue(t.srv.state);
  await until(() => r.seen.length === 1, "the first request");
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const creator = webhook(db, id)?.created_by ?? "";
  const acc = principal(db, creator)?.account_id ?? "";
  disableAccount(t.srv.db, acc, t.srv.clock.nowMs());
  hold.open();
  await settled(t.srv.state);
  expect([webhook(db, id)?.state, r.seen.length]).toEqual(["paused", 1]);
  r.stop();
});
