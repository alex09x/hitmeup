/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// "Jump anywhere" on the desk without a display (crates/hitmeup-desktop
// tests/jump.rs, the CommandK board): an agent's new DM, sent to `dm:@name`,
// becomes the real DM (proven one-to-one, never by its label) once the chat
// list names it, open or not, and keeps sending there; Esc and a click outside
// close it and give the focus back, nothing behind it is clicked; a changed
// query chooses its first line; the chosen line is the one marked.

import { expect, test } from "bun:test";
import { jumpSelected, picks } from "../src/ui/desk-jump.ts";
import { open } from "../src/ui/desk-newdm.ts";
import { composer } from "../src/ui/desk-send.ts";
import { dm, group, msg, openOps, page, type Rig, rig, sends } from "./support.ts";

const member = (name: string, kind: string, roles: string[] = []) => ({
  id: `id-${name}`,
  name,
  kind,
  roles,
});

/** A desk with `chats`; members alex, bob, builder (an agent) and `more`. */
function deskWith(chats: unknown[], more: unknown[] = []): Rig {
  const r = rig(chats);
  r.event({
    e: "members",
    project: "P",
    members: page([
      member("alex", "human"),
      member("bob", "human"),
      member("builder", "agent", ["developer"]),
      ...more,
    ]),
  });
  r.asked();
  return r;
}

const desk = () => deskWith([group("G", "ops"), group("B", "builds"), dm("D1", "bob")]);

const shown = (r: Rig) =>
  picks(r.desk).map((p) => {
    if (p.pick === "person") return `@${p.hit.member.name}`;
    if (p.pick === "chat") return p.hit.row.label;
    return `m:${p.hit.id}`;
  });

const openChat = (r: Rig) => {
  if (r.desk.pane.pane !== "chat") throw new Error("a chat is open");
  return r.desk.pane.row;
};

/** Enter in the open composer: (submission, request). */
function enter(r: Rig): [string, unknown] {
  r.key("Enter");
  const s = sends(r.asked());
  expect(s.length).toBe(1);
  return [s[0]?.[0] ?? "", s[0]?.[2]];
}

const kept = (r: Rig, id: string) =>
  r.event({ e: "kept", submission: id, result: { ok: true, value: id } });
const text = (r: Rig) => [r.draft(), composer(r.desk)?.locked()];
const withBuilder = () => [
  group("G", "ops"),
  group("B", "builds"),
  dm("D1", "bob"),
  dm("D9", "builder"),
];

test("a new DM becomes the real one and keeps sending there", () => {
  const r = desk();
  r.jump();
  r.typeHere("bui");
  expect(shown(r)).toEqual(["@builder", "# builds"]);
  r.key("ArrowDown");
  expect(jumpSelected(r.desk)).toBe(1);
  r.key("ArrowUp");
  r.key("Enter");
  const row = openChat(r);
  expect([row.key[1], row.reference]).toEqual(["new:id-builder", "dm:@builder"]);
  expect(jumpSelected(r.desk)).toBeUndefined();
  expect(r.asked()).toEqual([]);
  r.typeHere("hello");
  const [first, request] = enter(r);
  expect(request).toEqual({ chat: "dm:@builder", body: "hello" });
  // The chat list names the DM: it becomes it; the outbox is told.
  r.event({ e: "chats", project: "P", chats: page(withBuilder()) });
  const real = r.desk.sidebar()?.direct[1];
  if (real === undefined) throw new Error("the real DM is listed");
  expect(r.desk.pane).toEqual({ pane: "chat", row: real });
  expect(r.asked()).toEqual([{ c: "open", row: real }]);
  expect(r.aliases).toContainEqual({
    c: "outbox",
    action: { act: "alias", project: "P", name: "dm:@builder", id: "D9" },
  });
  kept(r, first);
  expect(text(r)).toEqual(["", false]);
  // The second text goes to the real DM, and its word unlocks it.
  r.typeHere("again");
  const [second, req2] = enter(r);
  expect(req2).toEqual({ chat: "D9", body: "again" });
  kept(r, second);
  expect(text(r)).toEqual(["", false]);
});

test("a DM is the person's only when proven one-to-one", () => {
  // D7 shows only builder, but carol was in it too: not builder's DM.
  const three = {
    kind: "dm",
    id: "D7",
    ref: "D7",
    with: [{ name: "builder", kind: "agent", id: "id-builder" }],
    peers: ["id-builder", "id-carol"],
  };
  const r = deskWith([group("G", "ops"), three]);
  r.jump();
  r.typeHere("@builder");
  r.key("Enter");
  expect(openChat(r).key[1]).toBe("new:id-builder");
  expect(r.asked()).toEqual([]);
  expect(r.aliases).toEqual([]);
});

test("a new DM left for another chat still becomes the real one", () => {
  const r = desk();
  r.jump();
  r.typeHere("@builder");
  r.key("Enter");
  r.typeHere("half");
  openOps(r);
  r.event({ e: "chats", project: "P", chats: page(withBuilder()) });
  expect(openChat(r).label).toBe("# ops");
  r.asked();
  // Opened again: the real DM, with the draft.
  r.jump();
  r.typeHere("@builder");
  r.key("Enter");
  const row = openChat(r);
  expect(row.key[1]).toBe("dm:D9");
  expect(text(r)).toEqual(["half", false]);
  expect(r.asked()).toEqual([{ c: "open", row }]);
});

test("a changed query chooses its first line", () => {
  const r = desk();
  r.jump();
  r.typeHere("b");
  expect(shown(r)).toEqual(["@bob", "@builder", "# builds", "bob"]);
  for (let i = 0; i < 3; i++) r.key("ArrowDown");
  expect(jumpSelected(r.desk)).toBe(3);
  // Narrowed to one line: that line, and Enter opens it.
  r.typeHere("uilds");
  expect(shown(r)).toEqual(["# builds"]);
  expect(jumpSelected(r.desk)).toBe(0);
  r.key("Enter");
  const opened = r.asked();
  expect(opened.length === 1 && opened[0]?.c === "open" && opened[0].row.label).toBe("# builds");
});

test("the chosen line is the one marked, also after a new query", () => {
  // 8 agents, 8 rooms and 10 loaded messages: 26 lines.
  const rooms = Array.from({ length: 8 }, (_, i) => group(`R${i}`, `agent-room${i}`));
  const agents = Array.from({ length: 8 }, (_, i) => member(`agent${i}`, "agent"));
  const r = deskWith(rooms, agents);
  const load = r.live.beginChat(["P", "group:G"]);
  r.live.finishChat(
    load,
    page(Array.from({ length: 10 }, (_, i) => msg(`m${i}`, i + 1, ["bob", "human"], "agent note"))),
  );
  r.sync();
  r.jump();
  r.typeHere("agent");
  expect(shown(r).length).toBe(26);
  for (let i = 0; i < 25; i++) r.key("ArrowDown");
  expect(jumpSelected(r.desk)).toBe(25);
  expect(r.find("jump-25")?.className).toBe("pick chosen");
  // A new query (the same 26 lines): its first line is chosen.
  r.retypeHere("AGENT");
  expect(jumpSelected(r.desk)).toBe(0);
  expect(r.find("jump-0")?.className).toBe("pick chosen");
});

test("merged drafts are no waiting submissions", () => {
  // D9 is not yet proven builder's, so it is opened with an unrelated draft, and builder's new DM sends "mine".
  const unproven = {
    kind: "dm",
    id: "D9",
    ref: "D9",
    with: [{ name: "builder", kind: "agent", id: "id-builder" }],
  };
  const r = deskWith([group("G", "ops"), unproven]);
  const d9 = r.desk.sidebar()?.direct[0];
  if (d9 === undefined) throw new Error("D9");
  open(r.desk, d9);
  r.desk.draw();
  r.typeHere("unrelated");
  r.jump();
  r.typeHere("@builder");
  r.key("Enter");
  r.typeHere("mine");
  const [q, request] = enter(r);
  expect((request as { chat: string }).chat).toBe("dm:@builder");
  r.event({ e: "chats", project: "P", chats: page([group("G", "ops"), dm("D9", "builder")]) });
  expect(openChat(r).key[1]).toBe("dm:D9");
  expect(text(r)).toEqual(["unrelated mine", false]);
  kept(r, q);
  expect(text(r)).toEqual(["unrelated mine", false]);
  // No click: typing and Enter reach the composer that stayed.
  r.typeHere(" too");
  const [, req2] = enter(r);
  expect(req2).toEqual({ chat: "D9", body: "unrelated mine too" });
});

test("esc or a click outside closes and nothing behind is clicked", () => {
  const r = desk();
  openOps(r);
  r.typeHere("draft");
  r.asked();
  r.jump();
  r.typeHere("zz");
  expect(shown(r)).toEqual([]);
  r.key("Escape");
  r.typeHere("!");
  expect(jumpSelected(r.desk)).toBeUndefined();
  expect(r.draft()).toBe("draft!");
  // Open again; a press on the dim layer (over Send) closes it and sends nothing.
  r.jump();
  r.press("jump-scrim");
  expect(r.asked()).toEqual([]);
  expect(jumpSelected(r.desk)).toBeUndefined();
  r.typeHere("?");
  expect(r.draft()).toBe("draft!?");
});

test("a click opens a chat and a loaded message opens its chat", () => {
  const r = desk();
  const load = r.live.beginChat(["P", "group:G"]);
  r.live.finishChat(load, page([msg("m1", 1, ["builder", "agent"], "Build 812 is green")]));
  r.sync();
  r.jump();
  r.typeHere("#bui");
  expect(shown(r)).toEqual(["# builds"]);
  r.click("jump-0");
  let opened = r.asked();
  expect(opened.length === 1 && opened[0]?.c === "open" && opened[0].row.label).toBe("# builds");
  r.jump();
  r.typeHere("812");
  expect(shown(r)).toEqual(["m:m1"]);
  r.key("Enter");
  opened = r.asked();
  expect(opened.length === 1 && opened[0]?.c === "open" && opened[0].row.label).toBe("# ops");
});

test("a remote member nothing reaches never takes a local member's name", () => {
  // D8 is the old DM with a remote Carol whose link was revoked: shown by her name, with no address.
  const old = {
    kind: "dm",
    id: "D8",
    ref: "D8",
    peers: ["id-old"],
    with: [{ name: "carol", address: null, kind: "remote", id: "id-old" }],
    last: null,
    for_you: 0,
    for_you_more: false,
  };
  const chats = [group("G", "ops"), dm("D1", "bob"), old];
  const r = deskWith(chats, [member("carol", "human")]);
  r.jump();
  r.typeHere("@carol");
  r.key("Enter");
  const row = openChat(r);
  expect([row.key[1], row.reference]).toEqual(["new:id-carol", "dm:@carol"]);
  r.typeHere("hello");
  expect(enter(r)[1]).toEqual({ chat: "dm:@carol", body: "hello" });
  // The chat list comes again: the outbox learns bob's route, and none for the old remote DM.
  r.event({ e: "chats", project: "P", chats: page(chats) });
  r.asked();
  const routes = r.aliases.flatMap((c) =>
    c.c === "outbox" && c.action.act === "alias" ? [[c.action.name, c.action.id]] : [],
  );
  expect(routes).toContainEqual(["dm:@bob", "D1"]);
  expect(routes.every(([, id]) => id !== "D8")).toBe(true);
  expect(openChat(r).key[1]).toBe("new:id-carol");
});
