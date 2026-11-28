/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Projects board on the desk without a display (crates/hitmeup-desktop
// tests/projects_board.rs; its invite-token test is the network side's):
// opened from the rail; cards found and ordered; a card opens its project; a
// star is kept by the network process; New project and Join with an invite
// ask once, say why not, and open the project once it is listed.

import { expect, test } from "bun:test";
import type { Cmd, Res } from "../src/protocol.ts";
import { projectCards } from "../src/ui/desk-projects.ts";
import { boardsRig, type FakeStarter } from "./boards-support.ts";
import { page, type Rig, settle } from "./support.ts";

const group = (id: string, name: string, forYou: number, at: string) => ({
  kind: "group",
  id,
  name,
  ref: `#${name}`,
  last: { id: "M", seq: 1, at, preview: `news in ${name}` },
  for_you: forYou,
  for_you_more: false,
});

/** shop (P: 2 for you, older) and lab (Q: newer, nothing for you). */
function two(): [Rig, FakeStarter] {
  const [r, host] = boardsRig([group("G1", "ops", 2, "2026-11-17T09:00:00Z")]);
  r.event({
    e: "projects",
    projects: [
      ["P", "shop"],
      ["Q", "lab"],
    ],
  });
  r.event({
    e: "chats",
    project: "P",
    chats: page([group("G1", "ops", 2, "2026-11-17T09:00:00Z")]),
  });
  r.event({
    e: "chats",
    project: "Q",
    chats: page([group("G2", "sweeps", 0, "2026-11-17T10:00:00Z")]),
  });
  const me = { id: "id-alex", name: "alex", kind: "human", role: "owner", roles: [] };
  r.event({ e: "members", project: "P", members: page([me]) });
  r.click("all-projects");
  expect(r.desk.pane).toEqual({ pane: "projects" });
  return [r, host];
}

const creations = (cmds: Cmd[]) =>
  cmds.flatMap((c) => (c.c === "new_project" ? [[c.name, c.key]] : []));

const joined = (r: Rig, result: Res<[string, string]>, uncertain = false) =>
  r.event({ e: "project_joined", result, uncertain });

/** Type `text` into the open form's field. */
function typeForm(r: Rig, text: string): void {
  const input = r.find("form-input") as HTMLInputElement;
  if (!input.disabled) input.value += text;
}

const shown = (r: Rig) => projectCards(r.desk).map((c) => c.name);

test("cards are found, ordered and opened", () => {
  const [r] = two();
  // No favorites yet: the newest activity first.
  expect(shown(r)).toEqual(["lab", "shop"]);
  const shop = projectCards(r.desk)[1];
  expect([shop?.role, shop?.for_you]).toEqual(["you are an owner", 2]);
  expect(r.find("for-you-P")?.textContent).toBe("2 for you");
  r.click("order-for-you");
  expect(shown(r)).toEqual(["shop", "lab"]);
  r.click("order-all");
  expect(shown(r)).toEqual(["lab", "shop"]);
  // The search is focused; typing finds by name.
  const q = r.find("project-query") as HTMLInputElement;
  expect(r.doc.activeElement).toBe(q);
  q.value = "SHO";
  expect(shown(r)).toEqual(["shop"]);
  q.value = "zzz";
  expect(r.find("projects-empty")?.textContent).toBe("No project has that in its name.");
  q.value = "SHO";
  // The dense list shows the same lines.
  r.click("view-dense");
  expect(r.desk.boards.projects.dense).toBe(true);
  // A card opens its project.
  r.click("card-P");
  expect([r.desk.pane, r.desk.current]).toEqual([{ pane: "for_you" }, "P"]);
});

test("a star is kept by the network process", async () => {
  const [r, host] = two();
  host.starAnswer = { ok: true, value: ["P"] };
  r.click("star-P");
  await settle();
  expect(r.desk.pane).toEqual({ pane: "projects" });
  expect(host.stars).toEqual([["P", true]]);
  r.click("order-favorites");
  expect(shown(r)).toEqual(["shop", "lab"]);
  expect(r.find("star-P")?.textContent).toBe("★");
  host.starAnswer = { ok: true, value: [] };
  r.click("star-P");
  await settle();
  expect(host.stars.at(-1)).toEqual(["P", false]);
  expect(shown(r)).toEqual(["lab", "shop"]);
  // Not kept: said, the star stays for this run.
  host.starAnswer = { ok: false, why: "disk full" };
  r.click("star-Q");
  await settle();
  expect(r.find("board-note")?.textContent).toBe("Favorites are not kept: disk full");
  expect(shown(r)).toEqual(["lab", "shop"]);
  expect(r.desk.boards.favorites.has("Q")).toBe(true);
});

test("a star not kept leaves the stars read at the start as they are", async () => {
  const [r, host] = two();
  r.desk.setFavorites(["P"]);
  host.starAnswer = { ok: false, why: "disk full" };
  r.click("star-Q");
  await settle();
  expect([...r.desk.boards.favorites].sort()).toEqual(["P", "Q"]);
});

test("a new project is asked once and opened when listed", () => {
  const [r] = two();
  r.asked();
  r.click("new-project");
  expect(r.doc.activeElement).toBe(r.find("form-input"));
  typeForm(r, "ward");
  r.key("Enter");
  const first = creations(r.asked());
  expect(first.length).toBe(1);
  expect(first[0]?.[0]).toBe("ward");
  r.key("Enter");
  expect(r.asked()).toEqual([]);
  // Refused: said, the text kept, asked again (a new attempt: new key).
  joined(r, { ok: false, why: "The name is taken." });
  expect(r.find("board-note")?.textContent).toBe("The name is taken.");
  r.click("form-go");
  const again = creations(r.asked());
  expect(again[0]?.[0]).toBe("ward");
  expect(again[0]?.[1]).not.toBe(first[0]?.[1]);
  // Made: opened once the projects list it.
  joined(r, { ok: true, value: ["W", "ward"] });
  expect(r.desk.pane).toEqual({ pane: "projects" });
  expect(r.desk.boards.projects.form).toBeUndefined();
  r.event({
    e: "projects",
    projects: [
      ["P", "shop"],
      ["Q", "lab"],
      ["W", "ward"],
    ],
  });
  expect([r.desk.pane, r.desk.current]).toEqual([{ pane: "for_you" }, "W"]);
});

test("an invite link is asked as given", () => {
  const [r] = two();
  r.asked();
  r.click("join");
  typeForm(r, "https://h.example/invite/inv_ABC?x=1");
  r.click("form-go");
  expect(r.asked()).toEqual([{ c: "join_invite", invite: "https://h.example/invite/inv_ABC?x=1" }]);
  // Answered (refused): clicking Join again closes the form.
  joined(r, { ok: false, why: "The invite was used already." });
  r.click("join");
  expect(r.desk.boards.projects.form).toBeUndefined();
});
