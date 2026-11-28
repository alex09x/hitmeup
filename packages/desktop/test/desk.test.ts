/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The main window without a display (crates/hitmeup-desktop tests/desk.rs):
// the sidebar from the chat list, a chat's transcript with the work for you
// marked, text typed and sent with Enter or the Send button, emptied only
// once the outbox kept it; each chat keeping its own draft; projects that are
// gone leaving nothing; "Done for me"; a refused sign-in; a cut inbox and a
// waiting takeover said where they matter.

import { expect, test } from "bun:test";
import { open } from "../src/ui/desk-newdm.ts";
import { composer } from "../src/ui/desk-send.ts";
import { dm, group, msg, page, rig, sends } from "./support.ts";

test("the desk opens a chat and sends what is typed", () => {
  const r = rig([group("G", "ops")]);
  const load = r.live.beginChat(["P", "group:G"]);
  r.live.finishChat(
    load,
    page([
      msg("m1", 1, ["bob", "human"], "release cut"),
      msg("m2", 2, ["reviewer", "agent"], "@alex confirm?"),
    ]),
  );
  const n = {
    message_id: "m2",
    project_id: "P",
    chat: "ops",
    from_name: "reviewer",
    preview: "@alex confirm?",
    seq: 2,
    created_at: "2026-11-17T09:02:00Z",
  };
  r.live.apply({ type: "notice", cursor: "c", project_id: "P", data: n });
  r.sync();
  const d = r.desk;
  expect(d.project()?.[1]).toBe("shop");
  expect(d.forYou().length).toBe(1);
  const row = d.sidebar()?.groups[0];
  if (row === undefined) throw new Error("a group row");
  expect(row.label).toBe("# ops");
  open(d, row);
  r.desk.draw();
  expect(r.asked()).toEqual([{ c: "open", row }]);
  expect(d.rows().map((m) => [m.body, m.for_you])).toEqual([
    ["release cut", false],
    ["@alex confirm?", true],
  ]);
  // Typed, Enter: asked to keep it; the text stays, locked, until the outbox's word.
  r.type("ship it ✅");
  r.key("Enter");
  const asked = r.asked();
  const s = sends(asked);
  expect(asked.length).toBe(1);
  expect([s[0]?.[1], s[0]?.[2]]).toEqual(["P", { chat: "#ops", body: "ship it ✅" }]);
  expect([r.draft(), composer(d)?.locked()]).toEqual(["ship it ✅", true]);
  // Enter again while it is being kept asks nothing.
  r.key("Enter");
  expect(r.asked()).toEqual([]);
  // Kept: the composer is empty and open again.
  r.event({ e: "kept", submission: s[0]?.[0] ?? "", result: { ok: true, value: "E1" } });
  expect([r.draft(), composer(d)?.locked()]).toEqual(["", false]);
  // Enter on nothing asks nothing.
  r.key("Enter");
  expect(r.asked()).toEqual([]);
  // Done for me acknowledges the viewer's own delivery.
  const f = d.forYou()[0];
  if (f === undefined) throw new Error("a thing for you");
  d.done(f);
  d.showForYou();
  expect(r.asked()).toEqual([{ c: "ack", project: "P", message: "m2" }]);
  expect(d.pane).toEqual({ pane: "for_you" });
});

test("each chat keeps its own draft", () => {
  const r = rig([group("G", "ops"), dm("D1", "bob")]);
  r.event({
    e: "projects",
    projects: [
      ["P", "shop"],
      ["Q", "lab"],
    ],
  });
  r.event({ e: "chats", project: "Q", chats: page([group("H", "bench")]) });
  const d = r.desk;
  const ops = d.sidebar()?.groups[0];
  const bob = d.sidebar()?.direct[0];
  if (ops === undefined || bob === undefined) throw new Error("rows");
  // A private draft in #ops; then bob's DM: its composer is empty.
  open(d, ops);
  r.desk.draw();
  r.type("private for ops");
  open(d, bob);
  r.desk.draw();
  expect(r.draft()).toBe("");
  // Enter in bob's DM sends bob's text to bob, never the #ops draft.
  r.type("hi bob");
  r.key("Enter");
  const s = sends(r.asked());
  expect(s.length).toBe(1);
  expect([s[0]?.[1], s[0]?.[2]]).toEqual(["P", { chat: "D1", body: "hi bob" }]);
  // Another project's chat: its own empty composer.
  d.chooseProject("Q");
  const bench = d.sidebar()?.groups[0];
  if (bench === undefined) throw new Error("bench");
  open(d, bench);
  r.desk.draw();
  expect(r.draft()).toBe("");
  // Back in #ops: the draft is there, unsent.
  d.chooseProject("P");
  open(d, ops);
  r.desk.draw();
  expect(r.draft()).toBe("private for ops");
});

test("the Send button takes the same path as Enter", () => {
  const r = rig([group("G", "ops")]);
  const ops = r.desk.sidebar()?.groups[0];
  if (ops === undefined) throw new Error("ops");
  open(r.desk, ops);
  r.desk.draw();
  r.type("by click");
  r.asked();
  r.click("send");
  const asked = r.asked();
  const s = sends(asked);
  expect(asked.length).toBe(1);
  expect([s[0]?.[1], s[0]?.[2]]).toEqual(["P", { chat: "#ops", body: "by click" }]);
});

test("a project that is gone leaves nothing", () => {
  const r = rig([group("G", "ops")]);
  r.event({
    e: "projects",
    projects: [
      ["P", "shop"],
      ["Q", "lab"],
    ],
  });
  r.event({ e: "chats", project: "Q", chats: page([group("H", "bench")]) });
  const d = r.desk;
  const ops = d.sidebar()?.groups[0];
  if (ops === undefined) throw new Error("ops");
  open(d, ops);
  r.desk.draw();
  r.type("draft");
  r.asked();
  // P's grant ended; a late chat list of P is not shown again.
  r.event({ e: "projects", projects: [["Q", "lab"]] });
  r.event({ e: "chats", project: "P", chats: page([group("G", "ops")]) });
  expect(d.pane).toEqual({ pane: "for_you" });
  expect(d.project()?.[0]).toBe("Q");
  expect(composer(d)).toBeUndefined();
  d.chooseProject("P");
  expect(d.sidebar()).toBeUndefined();
});

test("a refused sign-in asks the root once", () => {
  const r = rig([]);
  const asked: string[] = [];
  r.desk.onSignInNeeded = (why) => void asked.push(why);
  r.event({ e: "sign_in", why: "auth.invalid: revoked" });
  r.event({ e: "sign_in", why: "auth.invalid: revoked" });
  expect(asked.length).toBe(1);
  expect(asked[0]).toContain("auth.invalid");
});

test("a cut inbox and a waiting takeover are said where they matter", () => {
  // In For you, not only in the status line; and the person may give a held-up takeover up.
  const r = rig([group("G", "ops")]);
  const load = r.live.beginInbox();
  r.live.finishInbox(load, [{ items: [] }], true);
  r.sync();
  r.event({ e: "takeover", why: "held by another app" });
  expect(r.desk.forYouMore()).toBe(true);
  expect(r.find("for-you-more")).not.toBeNull();
  r.asked();
  r.click("takeover-give-up");
  expect(r.asked()).toEqual([{ c: "outbox", action: { act: "give_up_takeover" } }]);
});
