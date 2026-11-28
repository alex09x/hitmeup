/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A try in two steps (crates/hitmeup-desktop-core/tests/outbox_steps.rs):
// while one is in flight the outbox takes new messages at once, never tries
// the busy entry or a later one of its chat, and still tries another chat;
// an answer after the person stopped the entry keeps it stopped, unless it
// was accepted. A new device takes the earlier outbox over; takeovers are
// noted per account as a chain.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { newId, Outbox } from "../src/outbox.ts";
import type { Answer } from "../src/outbox-types.ts";
import { done, handOver, pending } from "../src/takeover.ts";
import { lost, msg, OTHER, open, refused, SHOP, tempDir } from "./script.ts";

// The takeover race runs eight processes.
setDefaultTimeout(60_000);

const ok = (value: unknown): Answer => ({ ok: true, value });
const err = (error: unknown): Answer => ({ ok: false, error });

test("the outbox is free while a try is in flight", () => {
  const d = tempDir();
  let o = open(d);
  const a = o.add(SHOP, msg("#ops", "first"), 1_000);
  const t = o.nextTry(1_000);
  expect([t?.id, t?.tries]).toEqual([a, 1]);
  // In flight: a new message is kept at once, and saved.
  const b = o.add(SHOP, msg("#ops", "second"), 1_001);
  const c = o.add(OTHER, msg("#ops", "elsewhere"), 1_001);
  o.close();
  o = open(d);
  expect(o.entries().length).toBe(3);
  // (A restart has no try in flight: the first is due again, same key.)
  const t2 = o.nextTry(1_002);
  expect([t2?.id, t2?.tries]).toEqual([a, 2]);
  // Its chat waits; the other project's chat does not.
  expect(o.nextTry(1_002)?.id).toBe(c);
  // b waits behind a.
  expect(o.nextTry(1_002)).toBeUndefined();
  // Settled: the next of its chat goes.
  if (t2 === undefined) throw new Error("no try");
  expect(o.settle(t2, ok({ message: { id: "M1" } }), 1_003)?.state).toBe("sent");
  expect(o.nextTry(1_003)?.id).toBe(b);
});

test("an answer after a stop keeps it stopped unless accepted", () => {
  const o = open(tempDir());
  const a = o.add(SHOP, msg("#ops", "one"), 1_000);
  const b = o.add(OTHER, msg("#ops", "two"), 1_000);
  const ta = o.nextTry(1_000);
  const tb = o.nextTry(1_000);
  if (ta === undefined || tb === undefined) throw new Error("no try");
  // The person stops both while their tries are in flight.
  expect([o.stop(a, 1_001), o.stop(b, 1_001)]).toEqual([true, true]);
  // A refusal or a lost answer changes nothing: it may have been sent.
  expect(o.settle(ta, err(refused("chat.not_found", false)), 1_002)).toBeUndefined();
  expect(o.settle(ta, err(lost()), 1_002)).toBeUndefined();
  expect(o.get(a)?.state).toMatchObject({ state: "uncertain", released: true });
  // An acceptance is the truth: it was sent.
  expect(o.settle(tb, ok({ message: { id: "M2" } }), 1_002)?.state).toBe("sent");
  expect(o.get(b)?.state.state).toBe("sent");
  // Neither is tried again.
  expect(o.nextTry(9_999_999)).toBeUndefined();
});

test("one submission is kept once", () => {
  const o = open(tempDir());
  const id = newId();
  expect(o.addAs(id, SHOP, msg("#ops", "once"), 1)).toBe(id);
  expect(o.addAs(id, SHOP, msg("#ops", "once"), 2)).toBe(id);
  expect(o.entries().length).toBe(1);
  // Discarded, a late copy is not kept again.
  expect(o.cancel(id)).toBe(true);
  expect(() => o.addAs(id, SHOP, msg("#ops", "once"), 3)).toThrow();
  expect(o.entries()).toEqual([]);
  expect(() => o.addAs("not-an-id", SHOP, msg("#ops", "x"), 3)).toThrow();
});

test("a new device of the same account takes the earlier outbox over", () => {
  const d = tempDir();
  const old = Outbox.open(d, "OLD", "alex");
  const waiting = old.add(SHOP, msg("#ops", "waiting"), 1);
  const unsure = old.add(OTHER, msg("#ops", "unsure"), 1);
  // Tried once.
  expect(old.nextTry(1)?.id).toBe(waiting);
  old.stop(waiting, 2);
  const sent = old.add(SHOP, msg("#dev", "done"), 1);
  const t = old.nextTry(1, [unsure]);
  expect(t?.id).toBe(sent);
  if (t !== undefined) old.settle(t, ok({ message: { id: "M" } }), 3);
  old.close();
  const fresh = open(d, "NEW");
  const mine = fresh.add(SHOP, msg("#ops", "written after"), 5);
  // The earlier app still holds its outbox: not yet.
  const held = Outbox.open(d, "OLD", "alex");
  expect(() => fresh.adopt("OLD")).toThrow();
  held.close();
  // The sent one is not taken.
  expect(fresh.adopt("OLD")).toBe(2);
  // Earlier ones first.
  expect(fresh.entries().map((e) => e.id)).toEqual([waiting, unsure, mine]);
  expect(fresh.get(waiting)?.state).toMatchObject({ state: "uncertain", released: true });
  expect(fresh.get(unsure)?.state).toMatchObject({ state: "waiting", attempts: 0 });
  // The earlier file is gone; taking over again finds nothing.
  expect(existsSync(join(d, "outbox-OLD.json"))).toBe(false);
  // Its lock file stays: one path, one lock.
  expect(existsSync(join(d, "outbox-OLD.lock"))).toBe(true);
  expect(fresh.adopt("OLD")).toBe(0);
  // Its own outbox is held by itself.
  expect(() => fresh.adopt("NEW")).toThrow();
});

test("takeovers are noted per account as a chain", () => {
  const dir = tempDir();
  const s = "https://h.example";
  expect(pending(dir, s, "alex", "C")).toEqual([]);
  handOver(dir, s, "alex", "A");
  handOver(dir, s, "alex", "B");
  handOver(dir, s, "alex", "B");
  handOver(dir, s, "bob", "X");
  // C takes over A then B; B never itself; another account apart.
  expect(pending(dir, s, "alex", "C")).toEqual(["A", "B"]);
  expect(pending(dir, s, "alex", "B")).toEqual(["A"]);
  expect(pending(dir, "https://other.example", "alex", "C")).toEqual([]);
  expect(pending(dir, s, "bob", "Y")).toEqual(["X"]);
  done(dir, s, "alex", "B");
  expect(pending(dir, s, "alex", "C")).toEqual(["A"]);
  done(dir, s, "alex", "A");
  expect(pending(dir, s, "alex", "C")).toEqual([]);
  expect(pending(dir, s, "bob", "Y")).toEqual(["X"]);
  // An unreadable record is an error, never "nothing waits".
  writeFileSync(join(dir, "takeover.json"), "{ damaged");
  expect(() => pending(dir, s, "alex", "C")).toThrow();
});

test("concurrent notes and dones lose nothing", async () => {
  // A done and a hand-over at the same time never erase each other's change
  // (one read-modify-write at a time), here across eight processes.
  const dir = tempDir();
  const s = "https://h.example";
  const takeover = join(import.meta.dir, "../src/takeover.ts");
  const code = (i: number) => `
    const { done, handOver } = await import(${JSON.stringify(takeover)});
    for (let j = 0; j < 10; j++) {
      handOver(${JSON.stringify(dir)}, ${JSON.stringify(s)}, "alex", "B${i}-" + j);
      handOver(${JSON.stringify(dir)}, ${JSON.stringify(s)}, "bob", "X${i}-" + j);
      done(${JSON.stringify(dir)}, ${JSON.stringify(s)}, "bob", "X${i}-" + j);
    }`;
  const runs = Array.from({ length: 8 }, (_, i) =>
    Bun.spawn([process.execPath, "-e", code(i)], { stdout: "ignore", stderr: "inherit" }),
  );
  expect(await Promise.all(runs.map((p) => p.exited))).toEqual(Array(8).fill(0));
  // Every note survived.
  expect(pending(dir, s, "alex", "C").length).toBe(80);
  expect(pending(dir, s, "bob", "Y")).toEqual([]);
  // Its path stays.
  expect(existsSync(join(dir, "takeover.lock"))).toBe(true);
});

test("a DM by name and by id keep one order", () => {
  const d = tempDir();
  let o = open(d);
  const dm = "01JDDM0000000000000000000A";
  const byName = o.add(SHOP, msg("dm:@bob", "first"), 1);
  const byId = o.add(SHOP, msg(dm, "second"), 2);
  const t = o.nextTry(2);
  if (t !== undefined) o.settle(t, err(lost()), 3);
  // Apart, the second goes while the first waits to be tried again.
  expect(o.nextTry(3)?.id).toBe(byId);
  o.close();
  o = open(d);
  expect(o.alias(SHOP, "dm:@bob", dm)).toBe(true);
  // Once.
  expect(o.alias(SHOP, "dm:@bob", dm)).toBe(false);
  // Kept across a restart: one order; the request as written.
  o.close();
  o = open(d);
  // The second waits behind the first.
  expect(o.nextTry(3)).toBeUndefined();
  expect((o.get(byName)?.request as { chat: string }).chat).toBe("dm:@bob");
  // Another project's is not touched.
  expect(o.alias(OTHER, "dm:@bob", dm)).toBe(false);
});
