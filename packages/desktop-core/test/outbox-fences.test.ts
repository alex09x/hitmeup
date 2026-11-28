/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the desktop outbox never does (crates/hitmeup-desktop-core/tests/
// outbox_fences.rs): send again on its own once the server may have
// forgotten the key; call a tried message "not sent"; let two writers lose
// each other's messages; keep a message whose save failed; take a proposal
// receipt for an unknown answer.

import { expect, test } from "bun:test";
import { chmodSync, statSync } from "node:fs";
import { join } from "node:path";
import { Outbox } from "../src/outbox.ts";
import { AUTO_RETRY_MS } from "../src/outbox-types.ts";
import { lost, msg, open, refused, Script, SHOP, tempDir } from "./script.ts";

const none = { sent: 0, proposed: 0, waiting: 0, failed: 0, uncertain: 0 };

test("a tried message becomes uncertain before the server forgets its key", async () => {
  const d = tempDir();
  let o = open(d);
  const s = Script.at(1_000).reply({ err: lost() });
  const a = o.add(SHOP, msg("#ops", "maybe sent"), 1_000);
  const b = o.add(SHOP, msg("#ops", "after it"), 1_000);
  await o.flush(s, s.clock());
  // Offline for a day.
  s.set(1_000 + AUTO_RETRY_MS);
  expect(await o.flush(s, s.clock())).toEqual({ ...none, uncertain: 1, waiting: 1 });
  // Never sent again on its own.
  expect(s.bodies()).toEqual(["maybe sent"]);
  expect(o.get(a)?.state).toMatchObject({ state: "uncertain", released: false });
  // Kept so across a restart, still holding its chat.
  o.close();
  o = open(d);
  expect(o.get(a)?.state).toMatchObject({ state: "uncertain", released: false });
  await o.flush(s, s.clock());
  expect(s.seen().length).toBe(1);
  // It may be on the server; and not under the same key.
  expect([o.cancel(a), o.retry(a, s.now())]).toEqual([false, false]);
  // The person sends it again as a new message: a new key, the old one released.
  const again = o.resend(a, s.now());
  expect(o.get(a)?.state).toMatchObject({ state: "uncertain", released: true });
  await o.flush(s, s.clock());
  expect(s.bodies()).toEqual(["maybe sent", "after it", "maybe sent"]);
  expect(s.seen()[2]?.[2]).toBe(again as string);
  expect(o.get(b)?.state.state).toBe("sent");
});

test("cancel takes only what surely is not on the server", async () => {
  const o = open(tempDir());
  const never = o.add(SHOP, msg("#dev", "never tried"), 1);
  expect(o.cancel(never)).toBe(true);
  const s = Script.at(5)
    .reply({ err: lost() })
    .reply({ err: refused("address.not_found", false) });
  const tried = o.add(SHOP, msg("#ops", "answer lost"), 5);
  const held = o.add(SHOP, msg("#ops", "behind it"), 5);
  const bad = o.add(SHOP, msg("dm:@nobody", "refused"), 5);
  await o.flush(s, s.clock());
  // The lost answer: tried, so not "not sent".
  expect(o.cancel(tried)).toBe(false);
  expect(o.get(tried)).toBeDefined();
  // A refusal holds nothing and may go.
  expect(o.get(bad)?.state.state).toBe("failed");
  expect(o.cancel(bad)).toBe(true);
  // Stopping the lost one keeps it visible and lets its chat move on.
  expect(o.stop(tried, 10)).toBe(true);
  expect(o.get(tried)?.state).toMatchObject({ state: "uncertain", released: true });
  // Never tried: cancel it instead.
  expect(o.stop(held, 10)).toBe(false);
  await o.flush(s, s.clock());
  expect(o.get(held)?.state.state).toBe("sent");
  // The sent one (at 5), then the stopped one (at 10).
  expect(o.forgetDone(6)).toBe(1);
  expect(o.forgetDone(11)).toBe(1);
  expect(o.entries()).toEqual([]);
});

test("a refusal is retried with the same key and holds nothing", async () => {
  const o = open(tempDir());
  const s = Script.at(5).reply({ err: refused("address.not_found", false) });
  const bad = o.add(SHOP, msg("dm:@nobody", "lost"), 1);
  const next = o.add(SHOP, msg("dm:@nobody", "after"), 2);
  expect(await o.flush(s, s.clock())).toEqual({ ...none, sent: 1, failed: 1 });
  s.set(100_000);
  await o.flush(s, s.clock());
  // Never tried again on its own.
  expect(s.seen().length).toBe(2);
  expect(o.retry(bad, 200_000)).toBe(true);
  expect(o.get(bad)?.first_try_at).toBeNull();
  s.set(200_000);
  await o.flush(s, s.clock());
  expect(s.seen()[2]?.[2]).toBe(bad);
  expect(o.get(bad)?.state.state).toBe("sent");
  // Sent: neither retried nor cancelled.
  expect([o.retry(next, 1), o.cancel(next)]).toEqual([false, false]);
});

test("a proposal receipt settles and an empty id does not", async () => {
  const o = open(tempDir());
  const receipt = { proposal: { id: "op-1", status: "queued", message_id: null } };
  const s = Script.at(1)
    .reply({ ok: { message: { id: "" } } })
    .reply({ ok: receipt });
  const a = o.add(SHOP, msg("#linked", "to the owner"), 1);
  const b = o.add(SHOP, msg("#linked", "next"), 1);
  await o.flush(s, s.clock());
  // An empty id.
  expect(o.get(a)?.state).toMatchObject({ state: "waiting", attempts: 1 });
  s.set(10_000);
  expect(await o.flush(s, s.clock())).toEqual({ ...none, sent: 1, proposed: 1 });
  expect(o.get(a)?.state).toEqual({ state: "proposed", proposal_id: "op-1", at: 10_000 });
  // The chat moved on.
  expect(o.get(b)?.state.state).toBe("sent");
});

test("one writer per outbox", () => {
  const d = tempDir();
  const first = open(d);
  expect(() => Outbox.open(d, "D1", "alex")).toThrow(/open already/);
  const other = open(d, "D2");
  other.add(SHOP, msg("#ops", "other device"), 1);
  first.add(SHOP, msg("#ops", "kept"), 1);
  first.close();
  const again = open(d);
  expect(again.entries().length).toBe(1);
  expect((again.entries()[0]?.request as { body: string }).body).toBe("kept");
});

test("a failed save leaves nothing behind", async () => {
  const d = tempDir();
  let o = open(d);
  chmodSync(d, 0o500);
  let failed = false;
  try {
    o.add(SHOP, msg("#ops", "not kept"), 1);
  } catch {
    failed = true;
  } finally {
    chmodSync(d, 0o700);
  }
  expect(failed).toBe(true);
  expect(o.entries()).toEqual([]);
  const s = Script.at(1);
  await o.flush(s, s.clock());
  // Nothing hidden was sent.
  expect(s.seen()).toEqual([]);
  o.close();
  o = open(d);
  expect(o.entries()).toEqual([]);
});

test("it survives a restart in an owner-only file", async () => {
  const d = tempDir();
  let o = open(d, "D/1");
  expect(() => o.add(SHOP, { body: "no chat" }, 1)).toThrow();
  const id = o.add(SHOP, msg("#ops", "kept"), 1);
  const s = Script.at(1).reply({ err: lost() });
  await o.flush(s, s.clock());
  const before = structuredClone(o.entries());
  o.close();
  o = open(d, "D/1");
  expect(o.entries()).toEqual(before);
  expect(o.get(id)?.first_try_at).toBe(1);
  expect(statSync(join(d, "outbox-D_1.json")).mode & 0o777).toBe(0o600);
});

test("a refusal after an unanswered try stays uncertain", async () => {
  const d = tempDir();
  let o = open(d);
  // The first try may have been accepted; the second is refused (the seat
  // was taken away meanwhile: rights come before the key's replay).
  const s = Script.at(1)
    .reply({ err: lost() })
    .reply({ err: refused("scope.forbidden", false) });
  const a = o.add(SHOP, msg("#ops", "maybe sent"), 1);
  const b = o.add(SHOP, msg("#ops", "behind it"), 1);
  await o.flush(s, s.clock());
  s.set(10_000);
  expect(await o.flush(s, s.clock())).toEqual({ ...none, uncertain: 1, waiting: 1 });
  const st = o.get(a)?.state;
  if (st?.state !== "uncertain") throw new Error("uncertain");
  expect([st.released, st.why.includes("scope.forbidden")]).toEqual([false, true]);
  // It may be on the server; never the same key again.
  expect([o.cancel(a), o.retry(a, 10_000)]).toEqual([false, false]);
  // Reopened and a day later (the seat back, the key forgotten): still
  // nothing is sent on its own, and its chat waits.
  o.close();
  o = open(d);
  s.set(10_000 + AUTO_RETRY_MS + 3_600_000);
  await o.flush(s, s.clock());
  expect(s.seen().length).toBe(2);
  expect(o.get(b)?.state).toMatchObject({ state: "waiting", attempts: 0 });
  // The first try is kept.
  expect(o.get(a)?.first_try_at).toBe(1);
});
