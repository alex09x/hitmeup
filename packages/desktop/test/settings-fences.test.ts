/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Settings board's fences (crates/hitmeup-desktop tests/
// settings_fences.rs): an invite's role can't change while it is asked and
// the granted role is shown; an earlier visit's invite never shows; a fresh
// read keeps unsaved edits; the controls are locked while a save is on its
// way; a stopped network side is said for reads, saves and invites; a failed
// read is asked again on the refresh, the values and edits kept; a partial
// save says which part took effect.

import { expect, test } from "bun:test";
import { unsaved } from "@hitmeup/desktop-core/src/settings.ts";
import type { Cmd } from "../src/protocol.ts";
import { inviteChoice } from "../src/ui/desk-members.ts";
import { settingsDraft, settingsUnsaved } from "../src/ui/desk-settings.ts";
import { boardsRig } from "./boards-support.ts";
import { page, type Rig } from "./support.ts";

function answer(r: Rig, generation: number, messages: string, files: string): void {
  const retention = { messages, attachments: files };
  const style = { mode: "warn", max_words: 25, locale: "en" };
  r.event({
    e: "settings",
    project: "P",
    generation,
    result: { ok: true, value: [retention, style] },
  });
}

const reads = (cmds: Cmd[]) => cmds.flatMap((c) => (c.c === "settings" ? [c.generation] : []));

/** The settings open as an owner, not answered yet: the read asked. */
function openUnread(r: Rig): number {
  const me = { id: "id-alex", name: "alex", kind: "human", role: "owner", roles: [] };
  r.event({ e: "members", project: "P", members: page([me]) });
  r.asked();
  r.click("settings");
  const g = reads(r.asked())[0];
  if (g === undefined) throw new Error("not read");
  return g;
}

function open(r: Rig): number {
  const g = openUnread(r);
  answer(r, g, "forever", "90d");
  return g;
}

const draft = (r: Rig) => {
  const d = settingsDraft(r.desk);
  if (d === undefined) throw new Error("no draft");
  return d;
};
const note = (r: Rig) => r.desk.boards.settings?.note;

function saveGen(r: Rig): number {
  const a = r.asked();
  const [c] = a;
  if (a.length !== 1 || c?.c !== "save_settings") throw new Error(JSON.stringify(a));
  return c.generation;
}

function inviteGen(r: Rig, role?: string): number {
  const a = r.asked();
  const [c] = a;
  if (a.length !== 1 || c?.c !== "invite" || (role !== undefined && c.role !== role))
    throw new Error(JSON.stringify(a));
  return c.generation;
}

test("an invite shows the granted role and only its own visit", () => {
  const [r] = boardsRig();
  open(r);
  r.click("section-invites");
  r.click("invite-owner");
  r.click("invite-make");
  const g = inviteGen(r, "owner");
  // While it is asked, the role can't change.
  r.click("invite-member");
  expect(inviteChoice(r.desk)[1]).toBe("owner");
  const made = (role: string) => ({
    url: "https://h/invite/x",
    role,
    expires_at: "2026-11-24T10:00:00Z",
  });
  r.event({
    e: "invited",
    project: "P",
    generation: g,
    result: { ok: true, value: made("owner") },
  });
  const shown = r.desk.boards.settings?.invite;
  expect(shown?.ok === true && (shown.value as { role: string }).role).toBe("owner");
  // Another visit: an earlier visit's late invite never shows there.
  r.click("invite-make");
  const g2 = inviteGen(r);
  r.click("settings");
  r.asked();
  r.click("section-invites");
  r.event({
    e: "invited",
    project: "P",
    generation: g2,
    result: { ok: true, value: made("owner") },
  });
  expect(r.desk.boards.settings?.invite).toBeUndefined();
  expect(r.find("invite-url")).toBeNull();
});

test("a fresh read keeps unsaved edits", () => {
  const [r] = boardsRig();
  open(r);
  r.click("files-7d");
  // A reconnect reads again; someone else changed the messages meanwhile.
  r.event({ e: "projects", projects: [["P", "shop"]] });
  const g = reads(r.asked()).at(-1) ?? 0;
  answer(r, g, "365d", "30d");
  expect([draft(r).messages, draft(r).files]).toEqual(["365d", "7d"]);
});

test("the controls are locked while a save is on its way", () => {
  const [r] = boardsRig();
  open(r);
  r.click("files-7d");
  r.click("settings-save");
  const g = saveGen(r);
  r.click("files-1d");
  expect(draft(r).files).toBe("7d");
  // The field takes no typing meanwhile.
  expect((r.find("settings-words") as HTMLInputElement).disabled).toBe(true);
  // The save settles: its read-back is the new baseline, nothing lost.
  r.event({ e: "settings_saved", project: "P", generation: g, retention: { kind: "saved" } });
  answer(r, g, "forever", "7d");
  expect(note(r)).toBe("Saved.");
  expect((r.find("settings-words") as HTMLInputElement).disabled).toBe(false);
  expect([r.desk.boards.settings?.was?.files, draft(r).files]).toEqual(["7d", "7d"]);
});

test("a stopped network side is said everywhere", () => {
  const [r] = boardsRig();
  open(r);
  r.stopped = true;
  r.click("files-7d");
  r.click("settings-save");
  expect(r.desk.boards.settings?.saving).toBe(false);
  expect(note(r)).toContain("network side stopped");
  expect(draft(r).files).toBe("7d");
  r.click("section-invites");
  r.click("invite-make");
  expect(r.desk.boards.settings?.inviting).toBe(false);
  expect(r.find("invite-error")?.textContent).toContain("network side stopped");
  r.click("settings");
  expect(r.desk.boards.settings?.unread).toContain("network side stopped");
  // Never asked again on the refresh: nothing can answer.
  r.stopped = false;
  r.desk.refresh();
  expect(reads(r.asked())).toEqual([]);
});

test("a failed read is asked again in place", () => {
  const [r] = boardsRig();
  const g = openUnread(r);
  r.event({ e: "settings", project: "P", generation: g, result: { ok: false, why: "503" } });
  expect(r.find("settings-error")?.textContent).toBe("503 Trying again.");
  r.desk.refresh();
  const again = reads(r.asked());
  expect(again.length).toBe(1);
  answer(r, again[0] ?? 0, "forever", "90d");
  expect(draft(r).files).toBe("90d");
  // A save commits but its read-back fails: the outcome is said, the values
  // stay, read again on the next refresh.
  r.click("files-7d");
  r.click("settings-save");
  const s = saveGen(r);
  r.event({ e: "settings_saved", project: "P", generation: s, retention: { kind: "saved" } });
  r.event({ e: "settings", project: "P", generation: s, result: { ok: false, why: "503" } });
  expect(note(r)).toBe("Saved.");
  expect(r.find("settings-stale")).not.toBeNull();
  expect(draft(r).files).toBe("7d");
  // No fresh read: the old 90 days is only LAST KNOWN, never "the server has".
  expect(settingsUnsaved(r.desk)).toEqual([false, [["Files", "90 days"]]]);
  expect(r.find("settings-unsaved")?.textContent).toContain("last known on the server: 90 days.");
  r.desk.refresh();
  const next = reads(r.asked());
  expect(next.length).toBe(1);
  // The fresh read confirms 7 days: nothing unsaved any more.
  answer(r, next[0] ?? 0, "forever", "7d");
  expect(settingsUnsaved(r.desk)).toBeUndefined();
});

test("a partial save says which part took effect", () => {
  const [r] = boardsRig();
  open(r);
  r.click("files-1d");
  r.click("mode-off");
  r.click("settings-save");
  const g = saveGen(r);
  r.event({
    e: "settings_saved",
    project: "P",
    generation: g,
    retention: { kind: "saved" },
    style: { kind: "unknown", why: "503 Service Unavailable" },
  });
  expect(note(r)).toStartWith("Retention saved. Style: no answer");
  // The read-back confirms: files 1 day took effect, the mode did not (still
  // warn). The draft keeps "off", and is shown as NOT stored, the server's
  // value named.
  answer(r, g, "forever", "1d");
  const was = r.desk.boards.settings?.was;
  if (was === undefined) throw new Error("not read");
  expect([was.files, was.mode]).toEqual(["1d", "warn"]);
  expect(draft(r).mode).toBe("off");
  expect(unsaved(draft(r), was)).toEqual([["When a sentence is too long", "Warn the agent"]]);
  expect(settingsUnsaved(r.desk)?.[0]).toBe(true);
  expect(r.find("settings-unsaved")).not.toBeNull();
});
