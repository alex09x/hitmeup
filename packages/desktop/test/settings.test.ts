/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A project's settings on the desk without a display (crates/hitmeup-desktop
// tests/settings.rs, and the member parts of tests/settings_you.rs): opened
// from the sidebar; "Messages and files" read, edited and saved (only what
// changed, once at a time, then shown as the server kept it), or put back; a
// member is told only owners and admins change them; invites up to one's own
// role, shown once; roles given within one's own and a removal asked twice;
// a late answer never counts; a project left takes its settings with it.

import { expect, test } from "bun:test";
import type { Cmd } from "../src/protocol.ts";
import { settingsDraft } from "../src/ui/desk-settings.ts";
import { boardsRig } from "./boards-support.ts";
import { page, type Rig } from "./support.ts";

const person = (name: string, role: string) => ({
  id: `id-${name}`,
  name,
  kind: "human",
  role,
  roles: [],
});

const members = (r: Rig, ms: unknown[]) =>
  r.event({ e: "members", project: "P", members: page(ms) });

function answer(r: Rig, generation: number, files: string, words: number): void {
  const retention = { messages: "forever", attachments: files };
  const style = { mode: "warn", max_words: words, locale: "en" };
  r.event({
    e: "settings",
    project: "P",
    generation,
    result: { ok: true, value: [retention, style] },
  });
}

/** The settings open as `role`, read: the generation asked. */
function open(r: Rig, role: string): number {
  members(r, [person("alex", role)]);
  r.asked();
  r.click("settings");
  expect(r.desk.pane).toEqual({ pane: "settings" });
  const a = r.asked();
  const [c] = a;
  if (a.length !== 1 || c?.c !== "settings" || c.project !== "P")
    throw new Error(JSON.stringify(a));
  answer(r, c.generation, "90d", 25);
  return c.generation;
}

const saves = (cmds: Cmd[]) => cmds.flatMap((c) => (c.c === "save_settings" ? [c] : []));
const note = (r: Rig) => r.find("settings-note")?.textContent ?? undefined;

/** Type `text` as the longest sentence. */
function words(r: Rig, text: string): void {
  const input = r.find("settings-words") as HTMLInputElement;
  input.value = text;
}

test("an owner saves only what changed and sees what was kept", () => {
  const [r] = boardsRig();
  const g = open(r, "owner");
  r.click("files-30d");
  r.click("locale-none");
  words(r, "20");
  r.click("settings-save");
  const s = saves(r.asked());
  expect(s.length).toBe(1);
  const g2 = s[0]?.generation ?? 0;
  expect(g2).toBeGreaterThan(g);
  expect(s[0]?.retention).toEqual({ attachments: "30d" });
  expect(s[0]?.style).toEqual({ locale: "", max_words: 20 });
  expect((r.find("settings-words") as HTMLInputElement).disabled).toBe(true);
  expect(r.find("settings-save")?.textContent).toBe("Saving…");
  // Once at a time; an answer to an older read never counts.
  r.click("settings-save");
  expect(saves(r.asked())).toEqual([]);
  answer(r, g, "1d", 99);
  r.event({
    e: "settings_saved",
    project: "P",
    generation: g2,
    retention: { kind: "saved" },
    style: { kind: "saved" },
  });
  // The read-back: what the server kept (the language cleared too).
  const retention = { messages: "forever", attachments: "30d" };
  const style = { mode: "warn", max_words: 20, locale: "" };
  r.event({
    e: "settings",
    project: "P",
    generation: g2,
    result: { ok: true, value: [retention, style] },
  });
  expect(note(r)).toBe("Saved.");
  const was = r.desk.boards.settings?.was;
  expect([was?.files, was?.max_words]).toEqual(["30d", "20"]);
  expect(r.find("settings-unsaved")).toBeNull();
  // Nothing changed now.
  r.click("settings-save");
  expect(note(r)).toBe("Nothing changed.");
});

test("a bad value or a member is told, and Cancel puts it back", () => {
  const [r] = boardsRig();
  open(r, "owner");
  words(r, "3");
  r.click("settings-save");
  expect(saves(r.asked())).toEqual([]);
  expect(note(r)).toBe("The longest sentence is 5 to 100 words.");
  r.click("files-7d");
  r.click("settings-cancel");
  const d = settingsDraft(r.desk);
  expect([d?.files, d?.max_words]).toEqual(["90d", "25"]);
  // A member: said, nothing asked (the server would refuse too).
  members(r, [person("alex", "member")]);
  expect(r.find("settings-readonly")).not.toBeNull();
  r.click("files-7d");
  r.click("settings-save");
  expect(saves(r.asked())).toEqual([]);
  expect(note(r)).toBe("Only the project's owners and admins change these.");
});

test("a refused save is said and the edit kept to fix", () => {
  const [r] = boardsRig();
  open(r, "admin");
  r.click("files-7d");
  r.click("settings-save");
  const g = saves(r.asked())[0]?.generation ?? 0;
  r.event({
    e: "settings_saved",
    project: "P",
    generation: g,
    retention: { kind: "refused", why: "No." },
  });
  answer(r, g, "90d", 25);
  expect(note(r)).toBe("Retention not saved: No.");
  const [was, d] = [r.desk.boards.settings?.was, settingsDraft(r.desk)];
  expect([was?.files, d?.files]).toEqual(["90d", "7d"]);
  // Not stored, and a fresh read confirms it.
  expect(r.find("settings-unsaved")?.textContent).toContain(
    "Not stored: your changes above are not saved.",
  );
  expect(r.find("settings-unsaved")?.textContent).toContain("Files: the server has 90 days.");
});

test("invites go up to one's own role and show once", () => {
  const [r] = boardsRig();
  open(r, "admin");
  r.click("section-invites");
  expect(r.find("invite-owner")).toBeNull();
  r.click("invite-admin");
  r.click("invite-make");
  const a = r.asked();
  const [c] = a;
  if (a.length !== 1 || c?.c !== "invite" || c.role !== "admin") throw new Error(JSON.stringify(a));
  expect(r.find("invite-make")?.textContent).toBe("Making…");
  // The role can't change meanwhile, and one invite at a time.
  r.click("invite-member");
  r.click("invite-make");
  expect(r.asked()).toEqual([]);
  const made = {
    url: "https://h.example/invite/inv_X",
    role: "admin",
    expires_at: "2026-11-24T10:00:00Z",
  };
  r.event({
    e: "invited",
    project: "P",
    generation: c.generation,
    result: { ok: true, value: made },
  });
  expect(r.find("invite-url")?.textContent).toBe("https://h.example/invite/inv_X");
  expect(r.find("invite-grant")?.textContent).toBe("Invite made: joins as admin");
  r.click("invite-copy");
  expect(r.shell.copied).toEqual(["https://h.example/invite/inv_X"]);
});

test("settings go with their project", () => {
  const [r] = boardsRig();
  open(r, "owner");
  // Found again: read again.
  r.event({ e: "projects", projects: [["P", "shop"]] });
  expect(r.asked().at(-1)?.c).toBe("settings");
  // Left: gone, the pane too.
  r.event({ e: "projects", projects: [] });
  expect(r.desk.pane).toEqual({ pane: "for_you" });
  expect(r.desk.boards.settings).toBeUndefined();
});

const memberAct = (r: Rig) => {
  const a = r.asked();
  const [c] = a;
  if (a.length !== 1 || c?.c !== "member_act") throw new Error(JSON.stringify(a));
  return c;
};

/** The settings' Members, as an admin, with bob (member) and carol (owner). */
function openMembers(r: Rig): void {
  open(r, "admin");
  members(r, [person("alex", "admin"), person("bob", "member"), person("carol", "owner")]);
  r.click("section-members");
  r.asked();
}

test("an admin gives roles within their own and only its own answer shows", () => {
  const [r] = boardsRig();
  openMembers(r);
  expect(r.find("role-id-carol-member")).toBeNull();
  expect(r.find("role-id-alex-member")).toBeNull();
  expect(r.find("role-id-bob-owner")).toBeNull();
  r.click("role-id-bob-admin");
  const a1 = memberAct(r);
  expect(a1.act).toEqual({ act: "role", role: "admin" });
  r.click("remove-member:id-bob");
  expect(r.asked()).toEqual([]);
  expect(r.find("remove-member:id-bob")?.textContent).toBe("Remove now");
  r.click("remove-member:id-bob");
  const a2 = memberAct(r);
  expect(a2.act).toEqual({ act: "remove" });
  // The earlier action's answer is not the newest: not shown.
  r.event({
    e: "member_acted",
    project: "P",
    generation: a1.generation,
    result: { ok: true, value: null },
  });
  expect(r.find("settings-done")).toBeNull();
  r.event({
    e: "member_acted",
    project: "P",
    generation: a2.generation,
    result: { ok: false, why: "You can't." },
  });
  expect(r.find("settings-done")?.textContent).toBe("Not done: You can't.");
  // Reopened: a late answer of the earlier visit does not show.
  r.click("settings");
  r.click("section-members");
  r.event({
    e: "member_acted",
    project: "P",
    generation: a2.generation,
    result: { ok: true, value: null },
  });
  expect(r.find("settings-done")).toBeNull();
});

test("a stopped network side is said for members", () => {
  const [r] = boardsRig();
  openMembers(r);
  r.stopped = true;
  r.click("role-id-bob-admin");
  expect(r.find("settings-done")?.textContent).toContain("network side stopped");
});

test("the Agents section: loading, none yet, then each agent", () => {
  const [r] = boardsRig();
  r.asked();
  r.click("settings");
  r.click("section-agents");
  expect(r.find("settings-board")?.textContent).toContain("Loading the members…");
  members(r, [person("alex", "owner")]);
  expect(r.find("no-agents")?.textContent).toBe("No agents in shop yet");
  members(r, [person("alex", "owner"), { id: "id-bot", name: "bot", kind: "agent", roles: [] }]);
  r.click("agent-id-bot");
  expect(r.desk.pane).toEqual({ pane: "profile" });
});

test("the sections lead to You, Appearance and Servers", () => {
  const [r] = boardsRig();
  open(r, "owner");
  r.click("section-appearance");
  expect(r.desk.pane).toEqual({ pane: "appearance" });
  r.click("settings");
  r.click("section-servers");
  expect(r.desk.pane).toEqual({ pane: "servers" });
  r.click("settings");
  r.click("section-you");
  expect(r.desk.pane).toEqual({ pane: "you" });
});
