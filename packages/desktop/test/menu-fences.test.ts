/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The message menu's fences (crates/hitmeup-desktop tests/menu_fences.rs):
// what a reply answers is read from the chat as checked now (an edit shows, a
// deletion says so, a reconnect hides it, access lost or a project left drops
// it); the reply is part of a submission's identity, and a late receipt ends
// only its own reply; a pin on its way is said, and its outcome is said in its
// own chat.

import { expect, test } from "bun:test";
import { menuNote } from "../src/ui/desk-menu.ts";
import { open } from "../src/ui/desk-newdm.ts";
import { replies, replying } from "../src/ui/desk-reply.ts";
import { waiting } from "../src/ui/desk-send.ts";
import { dm, group, msg, openOps, page, type Rig, rig, sends } from "./support.ts";

function loadOps(r: Rig, msgs: unknown[]): void {
  const load = r.live.beginChat(["P", "group:G"]);
  r.live.finishChat(load, page(msgs));
  r.sync();
}

/** #ops open with bob's m1 and m2. */
function ops(): Rig {
  const r = rig([group("G", "ops"), dm("D", "bob")]);
  r.desk.keepWaitMs = 5;
  loadOps(r, [
    msg("m1", 1, ["bob", "human"], "release‮ cut\nnow"),
    msg("m2", 2, ["bob", "human"], "second"),
  ]);
  openOps(r);
  r.asked();
  return r;
}

const later = (r: Rig) =>
  new Promise((ok) => setTimeout(ok, r.desk.keepWaitMs + 5)).then(() => r.desk.draw());

const reply = (r: Rig, id: string) => {
  r.click(`msg-menu-${id}`);
  r.click("menu-reply");
};

test("what a reply answers follows the chat", () => {
  const r = ops();
  reply(r, "m1");
  // One safe line: the bidi mark and the newline are folded.
  expect(replying(r.desk)).toBe("bob · 09:01 — release cut now");
  // Edited: the new text.
  const edited: Record<string, unknown> = msg("m1", 1, ["bob", "human"], "release 2.4 cut");
  loadOps(r, [edited]);
  expect(replying(r.desk)).toBe("bob · 09:01 — release 2.4 cut");
  // Deleted (or expired): said so, never the old text.
  loadOps(r, [{ ...edited, deleted: { by: "bob" } }]);
  expect(replying(r.desk)).toBe("bob's message, no longer kept");
  // A reconnect: not checked again yet, nothing of it shown.
  r.live.newEpoch();
  r.sync();
  expect(replying(r.desk)).toBe("a message not shown now");
  // The chat no longer readable: the reply goes.
  r.event({ e: "chat_failed", key: ["P", "group:G"], why: "403", gone: true });
  expect(replying(r.desk)).toBeUndefined();
});

test("a project left takes its replies", () => {
  const r = ops();
  reply(r, "m1");
  r.event({ e: "projects", projects: [] });
  expect(replies(r.desk).size).toBe(0);
});

test("the same text answering another message is another submission", async () => {
  const r = ops();
  reply(r, "m1");
  r.type("yes");
  r.key("Enter");
  const first = sends(r.asked());
  expect((first[0]?.[2] as Record<string, unknown>).reply_to).toBe("m1");
  // No word in time; the same text now answers m2.
  await later(r);
  reply(r, "m2");
  r.key("Enter");
  const second = sends(r.asked());
  expect((second[0]?.[2] as Record<string, unknown>).reply_to).toBe("m2");
  expect(first[0]?.[0]).not.toBe(second[0]?.[0]);
  // m1's late receipt clears neither part of the newer draft: its text stays, and m2's reply.
  r.event({ e: "kept", submission: first[0]?.[0] ?? "", result: { ok: true, value: "E1" } });
  expect(String(replying(r.desk))).toContain("second");
  expect(r.draft()).toBe("yes");
  r.event({ e: "kept", submission: second[0]?.[0] ?? "", result: { ok: true, value: "E2" } });
  expect(replying(r.desk)).toBeUndefined();
  expect(r.draft()).toBe("");
});

test("a newer draft answering the same message is kept from an old receipt", async () => {
  const r = ops();
  reply(r, "m1");
  r.type("yes");
  r.key("Enter");
  const first = sends(r.asked());
  await later(r);
  // Put away and chosen again: a newer draft, the same parent and text.
  r.click("reply-cancel");
  reply(r, "m1");
  // Handed over now, the old submission would not own this draft.
  expect(waiting(r.desk)[0]?.draft).toBe(false);
  r.event({ e: "kept", submission: first[0]?.[0] ?? "", result: { ok: true, value: "E1" } });
  expect(r.draft()).toBe("yes");
  expect(replying(r.desk)).not.toBeUndefined();
  // Enter now: a new submission (the old one is done).
  r.key("Enter");
  const again = sends(r.asked());
  expect(again[0]?.[0]).not.toBe(first[0]?.[0]);
  expect((again[0]?.[2] as Record<string, unknown>).reply_to).toBe("m1");
});

test("a pin on its way is said and its outcome stays in its chat", () => {
  const r = ops();
  r.click("msg-menu-m1");
  r.click("menu-pin");
  const p = r.asked()[0];
  if (p?.c !== "pin") throw new Error("a pin");
  // A second pin: nothing asked, and said why.
  r.click("msg-menu-m2");
  r.click("menu-pin");
  expect(r.asked()).toEqual([]);
  expect(String(menuNote(r.desk))).toContain("on its way");
  // Elsewhere when the answer comes: not said there; said back in #ops.
  const bob = r.desk.sidebar()?.direct[0];
  if (bob === undefined) throw new Error("bob");
  open(r.desk, bob);
  r.event({ e: "pinned", generation: p.generation, result: { ok: true, value: null } });
  expect(menuNote(r.desk)).toBeUndefined();
  openOps(r);
  expect(menuNote(r.desk)).toBe("Pinned.");
});
