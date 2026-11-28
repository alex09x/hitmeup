/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A message's menu without a display (crates/hitmeup-desktop tests/menu.rs,
// the Interactions board): one open at a time; Reply in thread sends the next
// message as a reply, until it is kept or put away; Pin asks once at a time,
// its own answer said; Who got it is offered on one's own message only and
// shows its own trace; Copy link puts the link on the clipboard.

import { expect, test } from "bun:test";
import { menuNote, menuOpen, menuTrace } from "../src/ui/desk-menu.ts";
import { replying } from "../src/ui/desk-reply.ts";
import { group, msg, openOps, page, rig, sends } from "./support.ts";

/** #ops open with bob's m1 and alex's m2. */
function ops() {
  const r = rig([group("G", "ops")]);
  const load = r.live.beginChat(["P", "group:G"]);
  r.live.finishChat(
    load,
    page([
      msg("m1", 1, ["bob", "human"], "release cut"),
      msg("m2", 2, ["alex", "human"], "ship it"),
    ]),
  );
  r.sync();
  openOps(r);
  r.asked();
  return r;
}

test("reply in thread answers the message until kept", () => {
  const r = ops();
  r.click("msg-menu-m1");
  expect(r.find("msg-menu")).not.toBeNull();
  expect(menuOpen(r.desk)).toBe("m1");
  r.click("menu-reply");
  expect(menuOpen(r.desk)).toBeUndefined();
  expect(r.find("replying")).not.toBeNull();
  r.type("done on linux");
  r.key("Enter");
  let s = sends(r.asked());
  expect(s[0]?.[2]).toEqual({ chat: "#ops", body: "done on linux", reply_to: "m1" });
  r.event({ e: "kept", submission: s[0]?.[0] ?? "", result: { ok: true, value: "E1" } });
  expect(replying(r.desk)).toBeUndefined();
  // Put away before sending: the next message is not a reply.
  r.click("msg-menu-m1");
  r.click("menu-reply");
  r.click("reply-cancel");
  r.type("unrelated");
  r.key("Enter");
  s = sends(r.asked());
  expect((s[0]?.[2] as Record<string, unknown>).reply_to).toBeUndefined();
});

test("pin is asked once at a time and its answer said", () => {
  const r = ops();
  r.click("msg-menu-m1");
  r.click("menu-pin");
  const asked = r.asked();
  const p = asked[0];
  if (asked.length !== 1 || p?.c !== "pin" || p.message !== "m1" || !p.on)
    throw new Error(JSON.stringify(asked));
  const g = p.generation;
  r.click("msg-menu-m2");
  r.click("menu-pin");
  expect(r.asked()).toEqual([]);
  r.event({ e: "pinned", generation: g - 1, result: { ok: true, value: null } });
  // An earlier answer: the pin asked is still on its way.
  expect(r.desk.menu.pin).not.toBeUndefined();
  r.event({ e: "pinned", generation: g, result: { ok: false, why: "You can't pin in #ops." } });
  expect(menuNote(r.desk)).toBe("Not changed: You can't pin in #ops.");
});

test("who got it is for one's own message and shows its trace", () => {
  const r = ops();
  // bob's message: no trace offered.
  r.click("msg-menu-m1");
  expect(r.find("menu-trace")).toBeNull();
  r.click("msg-menu-m1");
  // alex's own.
  r.click("msg-menu-m2");
  r.click("menu-trace");
  const asked = r.asked();
  const t = asked[0];
  if (asked.length !== 1 || t?.c !== "trace" || t.message !== "m2")
    throw new Error(JSON.stringify(asked));
  const g = t.generation;
  const trace = {
    message_id: "m2",
    items: [
      {
        recipient: { name: "bob" },
        attention: "wake",
        reason: "reply",
        state: "acked",
        acked_at: "2026-11-17T09:50:00Z",
      },
      { recipient: { name: "builder" }, attention: "quiet", state: "delivered" },
    ],
  };
  r.event({
    e: "trace",
    project: "P",
    message: "m2",
    generation: g + 1,
    trace: { ok: true, value: { items: [] } },
  });
  expect(menuTrace(r.desk)?.result).toBeUndefined();
  r.event({
    e: "trace",
    project: "P",
    message: "m2",
    generation: g,
    trace: { ok: true, value: trace },
  });
  expect(r.find("msg-trace")).not.toBeNull();
  expect(menuTrace(r.desk)?.result).toEqual({ ok: true, value: trace });
  r.click("trace-close");
  expect(menuTrace(r.desk)).toBeUndefined();
});

test("copy link puts the link on the clipboard", () => {
  const r = ops();
  r.click("msg-menu-m1");
  r.click("menu-link");
  expect(r.shell.copied).toEqual(["hitmeup:shop/#ops/m1"]);
});

test("a stopped network side is said", () => {
  const r = ops();
  r.stopped = true;
  r.click("msg-menu-m1");
  r.click("menu-pin");
  expect(String(menuNote(r.desk))).toContain("network side stopped");
});
