/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Attaching files, more fences (crates/hitmeup-desktop tests/attach_more.rs):
// a chooser opened before its chat was refused lands nowhere; a message whose
// files the server lost goes back to its draft (a DM found by its person) and
// its entry stays; two drafts merged by a new DM are checked together; a new
// DM with files only becomes the real one too; a chooser is retired by a
// refusal after promotion and by a project's loss, and used once; every
// outcome of the prompt closes it.

import { expect, test } from "bun:test";
import type { ChatKey, Entry } from "@hitmeup/desktop-core";
import type { File } from "@hitmeup/desktop-core/src/attach.ts";
import type { Cmd } from "../src/protocol.ts";
import { k } from "../src/ui/desk.ts";
import { attachTo, attachWith, chooseFiles, files, openChooser } from "../src/ui/desk-attach.ts";
import { open } from "../src/ui/desk-newdm.ts";
import { backToDraft, entryLostFiles } from "../src/ui/desk-outbox.ts";
import { group, msg, openOps, page, type Rig, rig, sends } from "./support.ts";

const OPS: ChatKey = ["P", "group:G"];
const NEW: ChatKey = ["P", "new:id-bob"];
const D1: ChatKey = ["P", "dm:D1"];
const bobDm = () => ({
  kind: "dm",
  id: "D1",
  ref: "D1",
  with: [{ name: "bob", kind: "human", id: "id-bob" }],
  peers: ["id-bob"],
  last: null,
  for_you: 0,
  for_you_more: false,
});
const a = { path: "/d/a.log", name: "a.log", size: 1 };
const uploads = (r: Rig) => r.asked().filter((c: Cmd) => c.c === "upload").length;

function openOpsLoaded(r: Rig): void {
  const load = r.live.beginChat(OPS);
  r.live.finishChat(load, page([msg("m1", 1, ["bob", "human"], "logs?")]));
  r.sync();
  openOps(r);
  r.asked();
}

const restore = (r: Rig, key: ChatKey, list: File[]) =>
  r.desk.attach.restore(r.desk, new Map([[k(key), [key, list]]]));

const arrived = (id: number, name: string): File => ({
  id,
  path: `/tmp/${name}`,
  name,
  size: 1,
  state: { kind: "arrived", sha256: "aa" },
});

/** Bob a member; a new DM to him opened from "jump anywhere". */
function openNewDm(r: Rig): void {
  r.event({
    e: "members",
    project: "P",
    members: page([{ id: "id-bob", name: "bob", kind: "human", roles: [] }]),
  });
  r.jump();
  r.typeHere("bob");
  r.key("Enter");
}

const lost = (chat: string, code: string, why: string): Entry => ({
  id: "E1",
  project: "P",
  request: { chat, body: "logs attached" },
  route: "x",
  created_at: 0,
  first_try_at: 1,
  state: { state: "failed", code, why },
});

test("a chooser opened before its chat was refused lands nowhere", () => {
  const r = rig([group("G", "ops")]);
  openOpsLoaded(r);
  const token = openChooser(r.desk, OPS);
  r.event({ e: "chat_failed", key: OPS, why: "403", gone: true });
  attachWith(r.desk, OPS, token, [a]);
  expect(uploads(r)).toBe(0);
  // Readable again: an old chooser still lands nowhere; a new one does.
  r.event({ e: "chat_loaded", key: OPS });
  attachWith(r.desk, OPS, token, [a]);
  expect(uploads(r)).toBe(0);
  attachWith(r.desk, OPS, openChooser(r.desk, OPS), [a]);
  expect(uploads(r)).toBe(1);
});

test("back to the draft finds a DM by its person and keeps the entry", () => {
  const r = rig([group("G", "ops"), bobDm()]);
  // The content collected, sent to dm:@bob before the DM's id was known.
  const e = lost("dm:@bob", "request.invalid", "An attachment's content isn't stored any more.");
  expect(entryLostFiles(e)).toBe(true);
  const dm = r.desk.sidebar()?.direct[0];
  if (dm === undefined) throw new Error("dm");
  open(r.desk, dm);
  r.desk.draw();
  r.asked();
  backToDraft(r.desk, e);
  backToDraft(r.desk, e);
  expect(r.draft()).toBe("logs attached");
  expect(r.asked()).toEqual([]);
  // The new draft is sent and kept: the old entry still stays until it is discarded.
  r.key("Enter");
  const s = sends(r.asked());
  r.event({ e: "kept", submission: s[0]?.[0] ?? "", result: { ok: true, value: "E2" } });
  expect(r.asked()).toEqual([]);
});

/** A new DM to bob with `list`, then the chat list naming D1. */
function newDmBecomesReal(r: Rig, list: File[], opened: boolean): void {
  r.event({
    e: "members",
    project: "P",
    members: page([{ id: "id-bob", name: "bob", kind: "human", roles: [] }]),
  });
  if (opened) openNewDm(r);
  restore(r, NEW, list);
  r.event({ e: "chats", project: "P", chats: page([group("G", "ops"), bobDm()]) });
}

test("drafts merged by a new DM are checked together", () => {
  const r = rig([group("G", "ops")]);
  // The real DM's draft (handed over) already has deploy.yaml.
  restore(r, D1, [arrived(1, "deploy.yaml")]);
  newDmBecomesReal(r, [arrived(2, "deploy.yaml")], true);
  if (r.desk.pane.pane !== "chat") throw new Error("a chat");
  expect(r.desk.pane.row.key[1]).toBe("dm:D1");
  const list = files(r.desk);
  expect(list.length).toBe(2);
  const st = list[1]?.state;
  expect(st?.kind === "refused" && st.why).toContain("has this name");
});

test("a new DM with files only becomes the real one", () => {
  const r = rig([group("G", "ops")]);
  newDmBecomesReal(r, [arrived(1, "a.log")], false);
  const dm = r.desk.sidebar()?.direct[0];
  if (dm === undefined) throw new Error("dm");
  open(r.desk, dm);
  expect(files(r.desk).length).toBe(1);
});

test("a chooser is retired by a refusal after promotion and by project loss", () => {
  const r = rig([group("G", "ops")]);
  openNewDm(r);
  let token = openChooser(r.desk, NEW);
  // It becomes D1, D1 is refused, then loads again.
  r.event({ e: "chats", project: "P", chats: page([group("G", "ops"), bobDm()]) });
  r.event({ e: "chat_failed", key: D1, why: "403", gone: true });
  r.event({ e: "chat_loaded", key: D1 });
  r.asked();
  attachWith(r.desk, NEW, token, [a]);
  expect(uploads(r)).toBe(0);
  // Project P left and joined again while a chooser was open on ops.
  openOpsLoaded(r);
  token = openChooser(r.desk, OPS);
  r.event({ e: "projects", projects: [] });
  r.event({ e: "projects", projects: [["P", "shop"]] });
  r.event({ e: "chats", project: "P", chats: page([group("G", "ops"), bobDm()]) });
  openOpsLoaded(r);
  attachWith(r.desk, OPS, token, [a]);
  expect(uploads(r)).toBe(0);
  // Used once: the same number twice attaches once.
  token = openChooser(r.desk, OPS);
  attachWith(r.desk, OPS, token, [a]);
  attachWith(r.desk, OPS, token, [a]);
  expect(uploads(r)).toBe(1);
});

test("a late upload event never undoes a merge refusal", () => {
  const r = rig([group("G", "ops")]);
  restore(r, D1, [arrived(1, "deploy.yaml")]);
  openNewDm(r);
  attachTo(r.desk, NEW, [{ path: "/d/deploy.yaml", name: "deploy.yaml", size: 1 }]);
  const id = files(r.desk)[0]?.id ?? 0;
  r.asked();
  r.event({ e: "chats", project: "P", chats: page([group("G", "ops"), bobDm()]) });
  expect(r.asked()).toContainEqual({ c: "cancel_upload", file: id });
  // The upload's answer was already on its way.
  r.event({ e: "upload", file: id, state: { kind: "arrived", sha256: "bb" } });
  const dup = files(r.desk).find((f) => f.id === id)?.state;
  expect(dup?.kind === "refused" && dup.why).toContain("has this name");
});

test("two files of one name never go, even if both arrived", () => {
  const r = rig([group("G", "ops")]);
  restore(r, OPS, [arrived(1, "a.log"), arrived(2, "a.log")]);
  openOpsLoaded(r);
  r.type("logs");
  r.key("Enter");
  expect(sends(r.asked())).toEqual([]);
});

test("an unrelated kept message never discards a recovered entry", () => {
  const r = rig([group("G", "ops"), bobDm()]);
  const e = lost("dm:@bob", "address.not_found", "Nothing is at attachment x.");
  const dm = r.desk.sidebar()?.direct[0];
  if (dm === undefined) throw new Error("dm");
  open(r.desk, dm);
  r.desk.draw();
  backToDraft(r.desk, e);
  // The draft is replaced and another message sent and kept.
  r.retype("something else");
  r.key("Enter");
  const s = sends(r.asked());
  r.event({ e: "kept", submission: s[0]?.[0] ?? "", result: { ok: true, value: "E2" } });
  expect(r.asked()).toEqual([]);
  // It may be given back again.
  backToDraft(r.desk, e);
  expect(r.draft()).toBe("logs attached");
});

test("a cancelled or failed chooser is closed too", async () => {
  const r = rig([group("G", "ops")]);
  openOpsLoaded(r);
  r.shell.picks = [undefined, undefined, undefined, a];
  for (let i = 0; i < 3; i++) await chooseFiles(r.desk);
  expect(r.desk.attach.choosers.size).toBe(0);
  await chooseFiles(r.desk);
  expect(r.desk.attach.choosers.size).toBe(0);
  expect(uploads(r)).toBe(1);
});
