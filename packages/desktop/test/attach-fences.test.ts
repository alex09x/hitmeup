/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Attaching files, its fences (crates/hitmeup-desktop tests/attach_fences.rs):
// a choice lands on the draft it was made for (another project open
// meanwhile, or the project gone); a new DM that becomes real keeps its
// files; an interrupted file can be taken away; two files of one name are
// refused before upload; a queued message whose files the server collected
// goes back to its draft.

import { expect, test } from "bun:test";
import type { ChatKey, Entry } from "@hitmeup/desktop-core";
import type { Cmd } from "../src/protocol.ts";
import { attachPaths, attachTo, files } from "../src/ui/desk-attach.ts";
import { open } from "../src/ui/desk-newdm.ts";
import { backToDraft, entryLostFiles } from "../src/ui/desk-outbox.ts";
import { replying } from "../src/ui/desk-reply.ts";
import { group, msg, openOps, page, type Rig, rig, sends } from "./support.ts";

const OPS: ChatKey = ["P", "group:G"];

/** #ops of P open, and Q (lab) with #lab listed too. */
function two(): Rig {
  const r = rig([group("G", "ops")]);
  r.event({
    e: "projects",
    projects: [
      ["P", "shop"],
      ["Q", "lab"],
    ],
  });
  r.event({ e: "chats", project: "Q", chats: page([group("L", "lab")]) });
  const load = r.live.beginChat(OPS);
  r.live.finishChat(load, page([msg("m1", 1, ["bob", "human"], "logs?")]));
  r.sync();
  openOps(r);
  r.asked();
  return r;
}

const uploads = (asked: Cmd[]) =>
  asked.flatMap((c) => (c.c === "upload" ? [[c.project, c.file]] : []));
const file = (dir: string, name: string) => ({ path: `${dir}/${name}`, name, size: 1 });

test("a choice lands on the draft it was made for", () => {
  const r = two();
  // The chooser was opened on #ops; #lab of Q is open when it answers.
  r.desk.chooseProject("Q");
  const lab = r.desk.sidebar()?.groups[0];
  if (lab === undefined) throw new Error("lab");
  open(r.desk, lab);
  r.asked();
  attachTo(r.desk, OPS, [file("/d", "a.log")]);
  expect(uploads(r.asked())).toEqual([["P", 1]]);
  expect(files(r.desk)).toEqual([]);
  // P left: a late choice for #ops is dropped, and said.
  r.event({ e: "projects", projects: [["Q", "lab"]] });
  r.asked();
  attachTo(r.desk, OPS, [file("/d", "b.log")]);
  expect(uploads(r.asked())).toEqual([]);
  expect(r.desk.status).toContain("gone");
});

test("a taken-away interrupted file lets the rest go", () => {
  const r = two();
  attachPaths(r.desk, [file("/d", "a.log"), file("/d", "b.log")]);
  r.asked();
  r.event({ e: "upload", file: 1, state: { kind: "arrived", sha256: "aa" } });
  r.event({ e: "upload", file: 2, state: { kind: "interrupted", why: "Upload interrupted." } });
  r.click("file-remove-2");
  expect(r.asked()).toEqual([{ c: "cancel_upload", file: 2 }]);
  r.type("logs");
  r.key("Enter");
  const s = sends(r.asked());
  expect((s[0]?.[2] as { attachments?: unknown }).attachments).toEqual([
    { name: "a.log", sha256: "aa" },
  ]);
});

test("two files of one name are refused before upload", () => {
  const r = two();
  attachPaths(r.desk, [file("/d1", "deploy.yaml"), file("/d2", "deploy.yaml")]);
  expect(uploads(r.asked()).length).toBe(1);
  const st = files(r.desk)[1]?.state;
  expect(st?.kind === "refused" && st.why).toContain("has this name");
});

test("a queued message whose files are gone goes back to its draft", () => {
  const r = two();
  const lost: Entry = {
    id: "E1",
    project: "P",
    request: {
      chat: "#ops",
      body: "logs attached",
      reply_to: "m1",
      attachments: [{ name: "a.log", sha256: "aa" }],
    },
    route: "group:#ops",
    created_at: 0,
    first_try_at: 1,
    state: { state: "failed", code: "address.not_found", why: "Nothing is at attachment a.log." },
  };
  expect(entryLostFiles(lost)).toBe(true);
  backToDraft(r.desk, lost);
  expect(r.draft()).toBe("logs attached");
  expect(replying(r.desk)).not.toBeUndefined();
  // The entry stays until the person discards it.
  expect(r.asked()).toEqual([]);
  expect(String(r.desk.sendNote(OPS))).toContain("attach them again");
});

test("a new DM that becomes real keeps its files", () => {
  const r = rig([group("G", "ops")]);
  r.event({
    e: "members",
    project: "P",
    members: page([{ id: "id-bob", name: "bob", kind: "human", roles: [] }]),
  });
  r.jump();
  r.typeHere("bob");
  r.key("Enter");
  if (r.desk.pane.pane !== "chat") throw new Error("a chat");
  expect(r.desk.pane.row.key[1]).toBe("new:id-bob");
  r.asked();
  attachPaths(r.desk, [file("/d", "a.log")]);
  r.asked();
  // The chat list names the DM: it becomes it, with its file.
  const dm = {
    kind: "dm",
    id: "D1",
    ref: "D1",
    with: [{ name: "bob", kind: "human", id: "id-bob" }],
    peers: ["id-bob"],
    last: null,
    for_you: 0,
    for_you_more: false,
  };
  r.event({ e: "chats", project: "P", chats: page([group("G", "ops"), dm]) });
  if (r.desk.pane.pane !== "chat") throw new Error("a chat");
  expect(r.desk.pane.row.key[1]).toBe("dm:D1");
  expect(files(r.desk).length).toBe(1);
  // Its upload still lands on it, and it goes with the message.
  r.event({ e: "upload", file: 1, state: { kind: "arrived", sha256: "aa" } });
  r.type("here");
  r.key("Enter");
  const s = sends(r.asked());
  expect((s[0]?.[2] as { attachments: { sha256: string }[] }).attachments[0]?.sha256).toBe("aa");
});
