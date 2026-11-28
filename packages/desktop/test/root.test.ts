/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The root through a whole sign-in-again cycle, its network sides played by
// the test (crates/hitmeup-desktop tests/root.rs): the desk is refused, the
// first run comes with why; the same account signs in again on the same
// server from a new device: the new desk takes over the earlier device's
// outbox and gets the draft back. Another account gets neither. No new
// sign-in starts until the signed-out device is noted.

import { expect, test } from "bun:test";
import type { Entry } from "@hitmeup/desktop-core";
import { messageRow } from "@hitmeup/desktop-core/src/present.ts";
import { k } from "../src/ui/desk.ts";
import { menuItem } from "../src/ui/desk-menu.ts";
import { replies } from "../src/ui/desk-reply.ts";
import { named } from "../src/ui/dom.ts";
import {
  draftOf,
  Fake,
  openOpsOf,
  rootWith,
  signInAgain,
  theDesk,
  theSignIn,
  who,
} from "./root-support.ts";
import { settle } from "./support.ts";

/** The Send ids desk `n` asked (taken). */
const sent = (fake: Fake, n: number) => {
  const d = fake.desks[n];
  const out = (d?.cmds ?? []).flatMap((c) => (c.c === "send" ? [c.submission] : []));
  if (d !== undefined) d.cmds = [];
  return out;
};

test("signing in again keeps the queue and the drafts", async () => {
  const fake = new Fake();
  const { root, key, type } = rootWith(fake, who("alex", "D1"));
  openOpsOf(fake, 0, root);
  // The draft answers bob's m1 (reply in thread).
  const m1 = messageRow(
    {
      id: "m1",
      from: { name: "bob", kind: "human" },
      body: "cut",
      created_at: "2026-11-17T09:41:00Z",
    },
    0,
    false,
  );
  menuItem(theDesk(root), { item: "reply" }, m1);
  type("half-written");
  // The same account again, from a new device.
  await signInAgain(fake, 0, who("alex", "D2"), root, key);
  // D1 was noted for a takeover before the next sign-in even began.
  expect(fake.desks[1]?.noted).toEqual(["D1"]);
  expect(fake.desks[0]?.stopped).toBe(true);
  openOpsOf(fake, 1, root);
  expect(draftOf(root)).toBe("half-written");
  expect(replies(theDesk(root)).get(k(["P", "group:G"]))?.[1]).toBe("m1");
  // Another account: none of alex's drafts.
  await signInAgain(fake, 1, who("bob", "D3"), root, key);
  expect(fake.desks[2]?.noted).toEqual(["D1", "D2"]);
  openOpsOf(fake, 2, root);
  expect(draftOf(root)).toBe("");
  expect(replies(theDesk(root)).size).toBe(0);
});

const waitingEntry = (id: string, body: string): Entry => ({
  id,
  project: "P",
  request: { chat: "#ops", body },
  route: "#ops",
  created_at: 1,
  first_try_at: null,
  state: { state: "waiting", attempts: 0, next_at: 1 },
});

test("a newer draft of the same text is never an older submission's", async () => {
  const fake = new Fake();
  const { root, key, type, win } = rootWith(fake, who("alex", "D1"));
  openOpsOf(fake, 0, root);
  theDesk(root).keepWaitMs = 5;
  type("same");
  key("Enter");
  const q = sent(fake, 0);
  expect(q.length).toBe(1);
  await new Promise((r) => setTimeout(r, 10));
  // The draft changed and "same" typed again (a newer draft); then signed in again.
  const c = theDesk(root).composers.get(k(["P", "group:G"]));
  if (c === undefined) throw new Error("composer");
  c.el.value = "";
  c.el.dispatchEvent(new win.Event("input") as unknown as globalThis.Event);
  type("same");
  await signInAgain(fake, 0, who("alex", "D2"), root, key);
  openOpsOf(fake, 1, root);
  expect(draftOf(root)).toBe("same");
  // The taken-over outbox holds Q: the newer draft stays.
  fake.desks[1]?.event({
    e: "outbox",
    result: { ok: true, value: [waitingEntry(q[0] ?? "", "same")] },
  });
  expect(draftOf(root)).toBe("same");
  // Sent, it is a new submission.
  key("Enter");
  const again = sent(fake, 1);
  expect(again.length).toBe(1);
  expect(again[0]).not.toBe(q[0]);
});

/** A desk that sent "queued" (its word never came), refused, then the same account signed in again. */
async function queuedThenSignedInAgain(fake: Fake) {
  const r = rootWith(fake, who("alex", "D1"));
  openOpsOf(fake, 0, r.root);
  r.type("queued");
  r.key("Enter");
  const q = sent(fake, 0);
  expect(q.length).toBe(1);
  await signInAgain(fake, 0, who("alex", "D2"), r.root, r.key);
  return { ...r, q: q[0] ?? "" };
}

test("a queued send sent again after signing in is the same message", async () => {
  const fake = new Fake();
  const { root, key, q } = await queuedThenSignedInAgain(fake);
  openOpsOf(fake, 1, root);
  expect(draftOf(root)).toBe("queued");
  key("Enter");
  expect(sent(fake, 1)).toEqual([q]);
});

test("a queued send found in the taken-over outbox is kept", async () => {
  const fake = new Fake();
  const { root, key, q } = await queuedThenSignedInAgain(fake);
  // The taken-over outbox holds it: its word, lost with the earlier sign-in, is that.
  fake.desks[1]?.event({ e: "outbox", result: { ok: true, value: [waitingEntry(q, "queued")] } });
  openOpsOf(fake, 1, root);
  expect(draftOf(root)).toBe("");
  key("Enter");
  expect(sent(fake, 1)).toEqual([]);
});

test("no new sign-in starts until the signed-out device is noted", async () => {
  const fake = new Fake();
  const { root, key, doc } = rootWith(fake, who("alex", "D1"));
  openOpsOf(fake, 0, root);
  fake.fail = 1;
  fake.desks[0]?.event({ e: "sign_in", why: "auth.invalid" });
  await settle();
  expect(String(theSignIn(root).blocked)).toContain("disk full");
  key("Enter");
  const run = fake.signIns.at(-1);
  expect(run?.cmds).toEqual([]);
  expect(fake.noted).toEqual([]);
  // Try again: noted now, the first run opens.
  named(doc, "Try again")?.click();
  await settle();
  expect(fake.noted).toEqual(["D1"]);
  expect(theSignIn(root).blocked).toBeUndefined();
  theSignIn(root).address.el.focus();
  key("Enter");
  expect(run?.cmds.some((c) => c.c === "begin")).toBe(true);
});
