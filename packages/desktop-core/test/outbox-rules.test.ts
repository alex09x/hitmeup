/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The desktop outbox's timing and order against a scripted server
// (crates/hitmeup-desktop-core/tests/outbox_rules.rs): one key per entry on
// every try; delays counted from the answer; the server's delay bounded;
// each chat's order kept across equivalent spellings; the next due time of a
// chat's head only.

import { expect, test } from "bun:test";
import { route } from "../src/outbox-route.ts";
import { delayMs } from "../src/outbox-send.ts";
import { lost, msg, OTHER, open, refused, Script, SHOP, tempDir } from "./script.ts";

const none = { sent: 0, proposed: 0, waiting: 0, failed: 0, uncertain: 0 };

test("one key per entry, backoff and the server's delay", async () => {
  const o = open(tempDir());
  const s = Script.at(1_000)
    .reply({ err: lost() })
    .reply({ err: refused("server.busy", true, 30) });
  const id = o.add(SHOP, msg("dm:@bob", "hi"), 1_000);
  expect(await o.flush(s, s.clock())).toEqual({ ...none, waiting: 1 });
  const e = o.get(id);
  // Saved before the request.
  expect(e?.first_try_at).toBe(1_000);
  expect(e?.state).toMatchObject({ state: "waiting", attempts: 1, next_at: 3_000 });
  s.set(2_999);
  await o.flush(s, s.clock());
  // Not due yet.
  expect(s.seen().length).toBe(1);
  s.set(3_000);
  await o.flush(s, s.clock());
  expect(o.get(id)?.state).toMatchObject({ state: "waiting", attempts: 2, next_at: 33_000 });
  s.set(33_000);
  expect((await o.flush(s, s.clock())).sent).toBe(1);
  expect(o.get(id)?.state).toEqual({ state: "sent", message_id: "M-hi", at: 33_000 });
  expect(s.seen().map((c) => c[2])).toEqual([id, id, id]);
});

test("delays count from the answer and later heads use the time now", async () => {
  const o = open(tempDir());
  // Each request takes 30 s.
  const s = Script.at(1_000)
    .reply({ err: lost() })
    .reply({ err: refused("server.busy", true, 5) });
  s.takes = 30_000;
  const a = o.add(SHOP, msg("#ops", "a"), 1_000);
  const b = o.add(SHOP, msg("#dev", "b"), 20_000);
  await o.flush(s, s.clock());
  // a: answered at 31 000, so 2 s from then. b: due at 20 000, decided at
  // 31 000, answered busy at 61 000, so 5 s from then.
  expect(o.get(a)?.state).toMatchObject({ state: "waiting", next_at: 33_000 });
  expect(o.get(b)?.state).toMatchObject({ state: "waiting", next_at: 66_000 });
});

test("the server's delay is bounded", async () => {
  expect(delayMs(1, Number.MAX_SAFE_INTEGER)).toBe(3_600_000);
  expect(delayMs(1, 0)).toBe(1_000);
  expect(delayMs(1)).toBe(2_000);
  expect(delayMs(40)).toBe(60_000);
  const o = open(tempDir());
  const s = Script.at(5).reply({ err: refused("server.busy", true, Number.MAX_SAFE_INTEGER) });
  const id = o.add(SHOP, msg("#ops", "x"), 5);
  await o.flush(s, s.clock());
  expect(o.get(id)?.state).toMatchObject({ state: "waiting", next_at: 3_600_005 });
});

test("equivalent spellings share one order key", () => {
  const me = "alex";
  const dm = route("dm:@bob,@carol", me);
  for (const same of ["dm:@carol,@bob", "DM:@Carol, @bob", "dm:@alex,@bob,@carol,@bob"]) {
    expect([same, route(same, me)]).toEqual([same, dm]);
  }
  expect(route("dm:@bob", me)).not.toBe(dm);
  for (const all of ["#all", "#*", "all", "*", " #ALL "]) expect(route(all, me)).toBe("#all");
  expect(route("#Ops", me)).toBe("#ops");
});

test("each chat's order is kept across spellings", async () => {
  const o = open(tempDir());
  o.add(SHOP, msg("dm:@bob,@carol", "a1"), 1);
  o.add(SHOP, msg("dm:@carol,@bob", "a2"), 2);
  o.add(SHOP, msg("#ops", "b1"), 3);
  o.add(OTHER, msg("dm:@bob,@carol", "c1"), 4);
  const s = Script.at(10).reply({ err: lost() });
  const f = await o.flush(s, s.clock());
  // a1 waits, so a2 (the same DM spelled otherwise) waits too.
  expect(s.bodies()).toEqual(["a1", "b1", "c1"]);
  expect(f).toEqual({ ...none, sent: 2, waiting: 2 });
  s.set(10_000);
  await o.flush(s, s.clock());
  expect(s.bodies()).toEqual(["a1", "b1", "c1", "a1", "a2"]);
});

test("the next due time is a chat's head", async () => {
  const o = open(tempDir());
  o.add(SHOP, msg("#ops", "a1"), 1_000);
  o.add(SHOP, msg("#ops", "a2"), 1_000);
  expect(o.nextDue()).toBe(1_000);
  const s = Script.at(1_000).reply({ err: lost() });
  await o.flush(s, s.clock());
  // a2 is due since 1 000 but can't go before a1 (3 000).
  expect(o.nextDue()).toBe(3_000);
  o.add(SHOP, msg("#dev", "b"), 5_000);
  expect(o.nextDue()).toBe(3_000);
  s.set(3_000);
  await o.flush(s, s.clock());
  expect(o.nextDue()).toBe(5_000);
  expect(s.bodies()).toEqual(["a1", "a1", "a2"]);
});

test("the project is its canonical id", async () => {
  const o = open(tempDir());
  expect(() => o.add("shop", msg("#ops", "by name"), 1)).toThrow(/project id/);
  // The same id spelled in lower case is the same project: one order.
  const a = o.add(SHOP.toLowerCase(), msg("#ops", "a1"), 1);
  o.add(SHOP, msg("#ops", "a2"), 1);
  expect(o.get(a)?.project).toBe(SHOP);
  const s = Script.at(1).reply({ err: lost() });
  await o.flush(s, s.clock());
  // a2 waits behind a1.
  expect(s.bodies()).toEqual(["a1"]);
  expect(o.nextDue()).toBe(2_001);
});
