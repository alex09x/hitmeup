/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A submitted text is never lost (crates/hitmeup-desktop tests/desk_outbox.rs):
// refused by the outbox, with the network side gone, with no word in time, or
// with sending off, the text stays with why; and the outbox's unsettled
// entries show in their chat with their state and the actions on them.

import { expect, test } from "bun:test";
import type { Entry, State } from "@hitmeup/desktop-core";
import type { Res } from "../src/protocol.ts";
import { describe, outboxLine, unsettled } from "../src/ui/desk-outbox.ts";
import { composer } from "../src/ui/desk-send.ts";
import { group, openOps, type Rig, rig, sends } from "./support.ts";

/** (composer text, locked, the chat's note). */
const state = (r: Rig) => [
  r.draft(),
  composer(r.desk)?.locked(),
  r.desk.sendNote(["P", "group:G"]),
];

/** Enter in the open composer: the id of the one Send it asked. */
function enter(r: Rig): string {
  r.key("Enter");
  const s = sends(r.asked());
  expect(s.length).toBe(1);
  return s[0]?.[0] ?? "";
}

const kept = (r: Rig, id: string, result: Res<string>) =>
  r.event({ e: "kept", submission: id, result });

const waitOut = async (r: Rig) => {
  await new Promise((ok) => setTimeout(ok, r.desk.keepWaitMs + 5));
  r.desk.draw();
};

const ready = () => {
  const r = rig([group("G", "ops")]);
  r.desk.keepWaitMs = 5;
  openOps(r);
  r.asked();
  return r;
};

test("a refused or unconfirmed text stays and is sent once", async () => {
  const r = ready();
  // Refused by the outbox (a disk error): the text stays, with why.
  r.type("one");
  const first = enter(r);
  kept(r, first, { ok: false, why: "cannot save: disk full" });
  let [text, locked, note] = state(r);
  expect([text, locked]).toEqual(["one", false]);
  expect(String(note)).toContain("disk full");
  // No word in time: the composer opens again, the text kept.
  const second = enter(r);
  expect(second).not.toBe(first);
  expect(state(r)[1]).toBe(true);
  await waitOut(r);
  [text, locked, note] = state(r);
  expect([text, locked]).toEqual(["one", false]);
  expect(String(note)).toContain("Not confirmed");
  // Enter again on the same draft: the SAME submission (never a second message).
  expect(enter(r)).toBe(second);
  // Both words come: the first empties the composer, the second is nothing.
  kept(r, second, { ok: true, value: second });
  expect(state(r)).toEqual(["", false, undefined]);
  kept(r, second, { ok: true, value: second });
  expect(state(r)).toEqual(["", false, undefined]);
  // The network side is gone: nothing is lost.
  r.stopped = true;
  r.type("two");
  r.key("Enter");
  [text, locked, note] = state(r);
  expect([text, locked]).toEqual(["two", false]);
  expect(String(note)).toContain("network side stopped");
});

test("an old word never owns a newer draft", async () => {
  const r = ready();
  r.type("first");
  const a = enter(r);
  await waitOut(r);
  // Changed, then sent: a newer submission holds the composer.
  r.retype("second");
  const b = enter(r);
  expect(a).not.toBe(b);
  // The old word: the newer draft stays, still locked by its own send.
  kept(r, a, { ok: true, value: a });
  const [text, locked, note] = state(r);
  expect([text, locked]).toEqual(["second", true]);
  expect(String(note)).toContain("earlier text was kept");
  kept(r, b, { ok: true, value: b });
  expect(state(r)).toEqual(["", false, undefined]);
  // The same text typed again is a newer draft: an old word keeps it.
  r.type("same");
  const c = enter(r);
  await waitOut(r);
  r.retype("");
  r.type("same");
  kept(r, c, { ok: true, value: c });
  expect(state(r).slice(0, 2)).toEqual(["same", false]);
});

test("sending off says why and keeps the text", () => {
  const r = ready();
  r.event({ e: "outbox", result: { ok: false, why: "this outbox is open already" } });
  r.type("three");
  r.key("Enter");
  expect(r.asked()).toEqual([]);
  const [text, locked, note] = state(r);
  expect([text, locked]).toEqual(["three", false]);
  expect(String(note)).toContain("open already");
  expect(outboxLine(r.desk)).toBe("Sending is off: this outbox is open already");
});

const entry = (id: string, chat: string, s: State): Entry => ({
  id,
  project: "P",
  request: { chat, body: `body ${id}` },
  route: chat,
  created_at: 1,
  first_try_at: 2,
  state: s,
});

test("the outbox shows its states and actions", () => {
  const r = ready();
  r.event({
    e: "outbox",
    result: {
      ok: true,
      value: [
        entry("E1", "#ops", { state: "failed", code: "chat.not_found", why: "no such chat" }),
        entry("E2", "#ops", { state: "uncertain", why: "no answer", at: 3, released: false }),
        entry("E3", "#ops", { state: "sent", message_id: "M", at: 3 }),
        entry("E4", "#dev", { state: "failed", code: "x", why: "y" }),
      ],
    },
  });
  expect(unsettled(r.desk).map((e) => e.id)).toEqual(["E1", "E2"]);
  expect(outboxLine(r.desk)).toBe("3 message(s) need you");
  // The buttons act on their entry.
  for (const [button, action] of [
    ["outbox-Try again-E1", { act: "retry", id: "E1" }],
    ["outbox-Discard-E1", { act: "cancel", id: "E1" }],
    ["outbox-Send again-E2", { act: "resend", id: "E2" }],
    ["outbox-Stop-E2", { act: "stop", id: "E2" }],
  ] as const) {
    r.click(button);
    expect(r.asked()).toEqual([{ c: "outbox", action }]);
  }
});

test("an entry whose chat is gone is still reachable", () => {
  // The chat left the sidebar; the footer's line opens every unsent message, with its actions.
  const r = rig([group("G", "ops")]);
  r.event({
    e: "outbox",
    result: {
      ok: true,
      value: [
        entry("E9", "#gone", { state: "failed", code: "chat.not_found", why: "no such chat" }),
      ],
    },
  });
  expect(r.desk.pane).toEqual({ pane: "for_you" });
  r.click("outbox-line");
  expect(r.desk.pane).toEqual({ pane: "outbox" });
  r.asked();
  r.click("outbox-Discard-E9");
  expect(r.asked()).toEqual([{ c: "outbox", action: { act: "cancel", id: "E9" } }]);
});

test("a tried message is never called not sent", () => {
  // After a lost answer it may be on the server.
  const [label, actions] = describe(
    entry("E1", "#ops", {
      state: "waiting",
      attempts: 1,
      next_at: 5,
      last_error: "cannot reach the server",
    }),
  );
  expect(label).toBe("Not confirmed yet; trying again with the same key: cannot reach the server");
  expect(actions).toEqual([["Stop", { act: "stop", id: "E1" }]]);
});
