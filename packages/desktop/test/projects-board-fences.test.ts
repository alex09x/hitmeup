/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Projects board's fences (crates/hitmeup-desktop tests/
// projects_board_fences.rs): after the projects are found again a card
// shows nothing of its chats until its chat list is read again; a form being
// asked can't be replaced, and its answer lands on it; a stopped network
// side is said; a creation whose answer was lost is tried again with the
// same key, once by itself, and opens once listed.

import { expect, test } from "bun:test";
import type { Cmd } from "../src/protocol.ts";
import { projectCards } from "../src/ui/desk-projects.ts";
import { boardsRig } from "./boards-support.ts";
import { page, type Rig } from "./support.ts";

const ops = (at: string, text: string) => ({
  kind: "group",
  id: "G1",
  name: "ops",
  ref: "#ops",
  last: { id: "M", seq: 1, at, preview: text },
  for_you: 2,
  for_you_more: false,
});

function board(): Rig {
  const [r] = boardsRig([ops("2026-11-17T09:00:00Z", "the private plan")]);
  r.click("all-projects");
  r.asked();
  return r;
}

function card(r: Rig): [string | undefined, number | undefined] {
  const c = projectCards(r.desk)[0];
  return [c?.last, c?.for_you];
}

const note = (r: Rig) => r.desk.boards.projects.note;
const creations = (cmds: Cmd[]) =>
  cmds.flatMap((c) => (c.c === "new_project" ? [[c.name, c.key]] : []));
const field = (r: Rig) => r.find("form-input") as HTMLInputElement;

/** Type into the open form, as a person does (nothing while it is locked). */
function typeForm(r: Rig, text: string): void {
  if (!field(r).disabled) field(r).value += text;
}

function lost(r: Rig): void {
  r.event({ e: "project_joined", result: { ok: false, why: "connection reset" }, uncertain: true });
  expect(note(r)).toContain("it may be done");
}

function listed(r: Rig, extra: [string, string][] = []): void {
  r.event({ e: "projects", projects: [["P", "shop"], ...extra] });
}

function create(r: Rig, name: string): string[][] {
  r.click("new-project");
  typeForm(r, name);
  r.click("form-go");
  return creations(r.asked());
}

test("a card shows nothing of its chats until they are read again", () => {
  const r = board();
  expect(card(r)).toEqual(["# ops · the private plan", 2]);
  // Found again (a reconnect), still a member: the old list is not shown.
  listed(r);
  expect(card(r)).toEqual(["Loading…", 0]);
  const all = {
    kind: "group",
    id: "G0",
    name: "all",
    ref: "#all",
    last: null,
    for_you: 0,
    for_you_more: false,
  };
  r.event({ e: "chats", project: "P", chats: page([all]) });
  expect(card(r)).toEqual(["Nothing written yet", 0]);
});

test("a form being asked stays and gets its own answer", () => {
  const r = board();
  expect(create(r, "ward").length).toBe(1);
  // Join can't replace it meanwhile; typing doesn't change what was asked.
  r.click("join");
  expect(note(r)).toBe("Waiting for the server's answer first.");
  expect(r.desk.boards.projects.form?.kind).toBe("new_project");
  typeForm(r, "zzz");
  expect(field(r).value).toBe("ward");
  // Its refusal is said under it, the text kept and unlocked.
  r.event({
    e: "project_joined",
    result: { ok: false, why: "The name is taken." },
    uncertain: false,
  });
  expect(r.find("board-note")?.textContent).toBe("The name is taken.");
  typeForm(r, "2");
  expect(field(r).value).toBe("ward2");
});

test("a stopped network side is said", () => {
  const r = board();
  r.click("new-project");
  typeForm(r, "ward");
  r.stopped = true;
  r.click("form-go");
  expect(r.desk.boards.projects.asking).toBe(false);
  expect(note(r)).toContain("network side stopped");
  expect(field(r).value).toBe("ward");
});

test("a creation whose answer was lost is asked again with its key", () => {
  const r = board();
  const first = create(r, "ward");
  lost(r);
  // The projects are found again (ward listed or not): the same request is
  // asked again; its replay decides, not the list.
  listed(r, [["W", "ward"]]);
  expect(creations(r.asked())).toEqual(first);
  expect(r.desk.boards.projects.asking).toBe(true);
  expect(r.desk.pane).toEqual({ pane: "projects" });
  r.event({ e: "project_joined", result: { ok: true, value: ["W", "ward"] }, uncertain: false });
  expect([r.desk.pane, r.desk.current]).toEqual([{ pane: "for_you" }, "W"]);
});

test("a lost answer is asked again by itself once only", () => {
  const r = board();
  const first = create(r, "ward");
  lost(r);
  listed(r);
  expect(creations(r.asked())).toEqual(first);
  r.event({ e: "project_joined", result: { ok: false, why: "503" }, uncertain: true });
  expect(note(r)).toContain("Press Enter");
  listed(r);
  listed(r);
  expect(creations(r.asked())).toEqual([]);
  r.click("form-go");
  expect(creations(r.asked())).toEqual(first);
});

test("an older project of the same name proves nothing", () => {
  const r = board();
  listed(r, [["W0", "ward"]]);
  r.asked();
  const first = create(r, "ward");
  lost(r);
  listed(r, [["W0", "ward"]]);
  expect(creations(r.asked())).toEqual(first);
  // The replay says why not: said, the form and its text stay.
  r.event({
    e: "project_joined",
    result: { ok: false, why: "The name is taken." },
    uncertain: false,
  });
  expect(note(r)).toBe("The name is taken.");
  expect(r.desk.boards.projects.form).toBeDefined();
  expect(r.desk.pane).toEqual({ pane: "projects" });
});

test("a later form is never touched by an earlier lost answer", () => {
  const r = board();
  create(r, "ward");
  lost(r);
  r.asked();
  // The person switches to Join and types an invite before the list.
  r.click("join");
  typeForm(r, "inv_X");
  listed(r, [["W", "ward"]]);
  expect(r.asked().filter((c) => c.c === "new_project" || c.c === "join_invite")).toEqual([]);
  expect([r.desk.boards.projects.form?.kind, field(r).value]).toEqual(["join", "inv_X"]);
  expect(r.desk.pane).toEqual({ pane: "projects" });
});
