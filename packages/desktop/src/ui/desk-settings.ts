/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A project's settings on the desk (crates/hitmeup-desktop src/
// desk_settings.rs): its sections; "Messages and files" read from the
// server, edited, saved (only what changed; then read again) or put back.
// Each read has a desk-lifetime generation: only the newest asked counts. A
// fresh read keeps the person's unsaved edits; the controls are locked while
// a save is on its way; each part's outcome is said; a failed read is asked
// again on the refresh, the edits kept meanwhile; a stopped network side is
// said. The server decides again: only owners and admins change settings.
// Members and invites are in desk-members.ts.

import type { Member } from "@hitmeup/desktop-core/src/jump.ts";
import {
  changes,
  fromServer,
  type Messages,
  mayEdit,
  type Outcome,
  problem,
  rebase,
  saveNote,
  unsaved,
} from "@hitmeup/desktop-core/src/settings.ts";
import type { Res } from "../protocol.ts";
import type { Desk } from "./desk.ts";
import { STOPPED } from "./desk-you.ts";
import { h } from "./dom.ts";

export type Section = "members" | "agents" | "messages" | "invites";

/** The settings shown. */
export class SettingsState {
  /** As the server has it, and as edited. */
  was: Messages | undefined;
  draft: Messages | undefined;
  /** Why the last read failed (the values shown may be older). */
  unread: string | undefined;
  /** The longest sentence, as typed (kept across drawings). */
  readonly words: HTMLInputElement;
  asked = 0;
  reading = false;
  saving = false;
  /** What became of the last save, or why it can't be. */
  note: string | undefined;
  /** A save took effect (or may have) and the server's values are not read since. */
  unverified = false;
  /** A save's read-back is on its way (after any outcome, a refusal too). */
  readBack = false;
  /** What was chosen meanwhile: kept through that read. */
  readonly touched = new Set<keyof Messages>();
  /** Save was pressed meanwhile: said until that read comes (beside the save's outcome). */
  waiting = false;
  inviteRole = "member";
  inviteAsked = 0;
  inviting = false;
  invite: Res<unknown> | undefined;
  /** The member removal waiting to be confirmed (`member:<id>`). */
  confirm: string | undefined;
  /** The newest member action asked, and what became of it. */
  memberAsked = 0;
  done: string | undefined;

  constructor(
    doc: Document,
    readonly project: string,
    public section: Section,
  ) {
    this.words = h(doc, "input", {
      class: "field words",
      test: "settings-words",
      placeholder: "25",
      on: {
        // Typed while a save is read back: kept through that read.
        input: () => {
          if (this.unverified || this.readBack) this.touched.add("max_words");
        },
      },
    });
  }
}

/** A save of these settings is on its way, or its read-back. */
const pending = (s: SettingsState) => s.saving || s.unverified || s.readBack;

/** Show project `project`'s settings at `section`. */
export function showSettings(d: Desk, project: string, section: Section): void {
  const b = d.boards;
  const now = b.settings;
  // Another project's settings with a save on its way, or not read back yet, are kept aside until
  // shown again: their answers still reach them, and they come back as they are (outcome, edits).
  if (now !== undefined && now.project !== project && pending(now))
    b.settingsAside.set(now.project, now);
  const kept = now?.project === project && pending(now) ? now : b.settingsAside.get(project);
  b.settingsAside.delete(project);
  if (kept !== undefined) {
    // The same settings: their save's answers still count, and no read races a save on its way.
    b.settings = kept;
    kept.section = section;
    kept.confirm = undefined;
    kept.done = undefined;
    // A new visit for invites and member actions: an earlier visit's answer never shows here
    // (and none is left waiting for it).
    kept.inviting = false;
    kept.invite = undefined;
    kept.inviteAsked = 0;
    kept.memberAsked = 0;
    // No save on its way: read the server's values now (none races a save). Until that read
    // comes, the values kept are not the server's now: Save waits for it, edits are kept through it.
    if (!kept.saving) {
      kept.unverified = true;
      // A read already on its way (a save's read-back) is that read.
      if (!kept.reading) readSettings(d);
    }
  } else {
    b.settings = new SettingsState(d.doc, project, section);
    readSettings(d);
  }
  d.pane = { pane: "settings" };
  d.notify();
}

/** The settings of `project` that answers about it reach: those shown, or those kept aside. */
export const settingsOf = (d: Desk, project: string): SettingsState | undefined =>
  d.boards.settings?.project === project ? d.boards.settings : d.boards.settingsAside.get(project);

/** The current project's settings (Messages and files). */
export function openSettings(d: Desk): void {
  if (d.current !== undefined) showSettings(d, d.current, "messages");
}

export function readSettings(d: Desk): void {
  const s = d.boards.settings;
  if (s === undefined) return;
  const g = d.generation();
  s.asked = g;
  s.reading = true;
  if (!d.ask({ c: "settings", project: s.project, generation: g })) {
    s.reading = false;
    s.unread = STOPPED;
    // Nothing will answer: no read-back is waited for any more.
    s.readBack = false;
    if (!s.unverified) s.waiting = false;
  }
}

/** The refresh: settings whose last read failed are read again, when nothing is on its way. */
export function refreshSettings(d: Desk): void {
  const s = d.boards.settings;
  const due =
    d.pane.pane === "settings" &&
    s !== undefined &&
    s.unread !== undefined &&
    !s.reading &&
    !s.saving &&
    s.unread !== STOPPED;
  if (due) readSettings(d);
}

/** The name of the settings' project. */
export function settingsProjectName(d: Desk): string | undefined {
  const s = d.boards.settings;
  return s === undefined ? undefined : d.projects.find(([id]) => id === s.project)?.[1];
}

export function setSection(d: Desk, section: Section): void {
  const s = d.boards.settings;
  if (s !== undefined) {
    s.section = section;
    s.confirm = undefined;
    s.done = undefined;
  }
  d.notify();
}

/** The members of the settings' project (undefined: not read yet). */
export function settingsMembers(d: Desk): Member[] | undefined {
  const s = d.boards.settings;
  return s === undefined ? [] : d.members.get(s.project);
}

/** The person's role in the settings' project. */
export const settingsRole = (d: Desk): string | undefined =>
  (settingsMembers(d) ?? []).find((m) => m.name === d.me && m.kind === "human")?.role;

export const settingsMayEdit = (d: Desk) => mayEdit(settingsRole(d));

/** The settings of `project` whose newest read or save is `generation`, if any. */
const owner = (d: Desk, project: string, generation: number) => {
  const s = settingsOf(d, project);
  return s !== undefined && s.asked === generation ? s : undefined;
};

/** The values of `s` as edited now (the longest sentence as typed). */
function draftOf(s: SettingsState | undefined): Messages | undefined {
  if (s?.draft === undefined) return undefined;
  return { ...s.draft, max_words: s.words.value };
}

/** The values as edited now (the longest sentence as typed). */
export const settingsDraft = (d: Desk): Messages | undefined => draftOf(d.boards.settings);

/** The server's values came (or why not): the baseline is the server's; unsaved edits stay. */
export function onSettings(
  d: Desk,
  project: string,
  generation: number,
  r: Res<[unknown, unknown]>,
): void {
  const s = owner(d, project, generation);
  if (s === undefined) return;
  const draft = draftOf(s);
  s.reading = false;
  // A save's read-back came (read or not): nothing of that save is on its way any more.
  s.readBack = false;
  if (!r.ok) {
    s.unread = r.why;
    // A refused save's read-back failed: Save is free again, so nothing is waited for.
    if (!s.unverified) s.waiting = false;
    return;
  }
  const now = fromServer(r.value[0], r.value[1]);
  const mine = draft !== undefined && s.was !== undefined ? rebase(draft, s.was, now) : now;
  // Chosen while a save was being read back: kept, even when it matches the old baseline.
  if (draft !== undefined) for (const k of s.touched) mine[k] = draft[k];
  s.touched.clear();
  // The draft is edited in place: never the baseline's own object.
  s.was = now;
  s.draft = { ...mine };
  // Only the wait is over: the save's outcome stays said.
  s.waiting = false;
  s.unverified = false;
  s.unread = undefined;
  if (s.words.value !== mine.max_words) s.words.value = mine.max_words;
}

/** Set `field` of the draft to `value` (not while a save is on its way); chosen while a save is read back, it is kept through that read, even when the value shown does not change. */
export function editSettings(
  d: Desk,
  field: "messages" | "files" | "mode" | "locale",
  value: string,
): void {
  const s = d.boards.settings;
  if (s !== undefined && !s.saving && s.draft !== undefined) {
    s.draft[field] = value;
    // A read-back on its way (after any save, a refused one too) rebases the draft: kept through it.
    if (s.unverified || s.readBack) s.touched.add(field);
  }
  d.notify();
}

/** Said while Save waits for the server's values after an earlier save. */
export const WAIT_FOR_READ =
  "Reading what the server kept first; press Save again once it is read.";

function lock(s: SettingsState, saving: boolean): void {
  s.saving = saving;
  s.words.disabled = saving;
}

/** Save what changed (once at a time; the controls locked meanwhile); or say why not. */
export function saveSettings(d: Desk): void {
  const s = d.boards.settings;
  const now = settingsDraft(d);
  if (s === undefined || now === undefined || s.was === undefined || s.saving) return;
  // A save took effect (or may have) but what the server kept is not read yet: the baseline is old, so a diff against it could miss a change.
  // A refused one's read-back is waited for too: a save now would replace the read it answers.
  if (s.unverified || s.readBack) {
    s.waiting = true;
    d.notify();
    return;
  }
  const why = settingsMayEdit(d)
    ? problem(now)
    : "Only the project's owners and admins change these.";
  const [retention, style] = changes(now, s.was);
  const note =
    why ?? (retention === undefined && style === undefined ? "Nothing changed." : undefined);
  if (note !== undefined) {
    s.note = note;
    d.notify();
    return;
  }
  const g = d.generation();
  s.asked = g;
  s.note = undefined;
  s.reading = false;
  lock(s, true);
  const ask: {
    c: "save_settings";
    project: string;
    generation: number;
    retention?: unknown;
    style?: unknown;
  } = {
    c: "save_settings",
    project: s.project,
    generation: g,
  };
  if (retention !== undefined) ask.retention = retention;
  if (style !== undefined) ask.style = style;
  if (!d.ask(ask)) {
    lock(s, false);
    s.note = STOPPED;
  }
  d.notify();
}

/** What became of each part of a save (what was kept comes next). */
export function onSaved(
  d: Desk,
  project: string,
  generation: number,
  retention: Outcome | undefined,
  style: Outcome | undefined,
): void {
  const s = owner(d, project, generation);
  if (s === undefined) return;
  lock(s, false);
  s.reading = true;
  // Its read-back comes next (even after a refusal): the settings stay as they are until it does.
  s.readBack = true;
  s.note = saveNote(retention, style);
  // Something may be stored now: the next save waits for a fresh read of the server's values.
  s.unverified = [retention, style].some((o) => o !== undefined && o.kind !== "refused");
}

/** Put the server's values back. */
export function cancelSettings(d: Desk): void {
  const s = d.boards.settings;
  if (s !== undefined && !s.saving) {
    s.draft = s.was === undefined ? undefined : { ...s.was };
    s.note = undefined;
    s.waiting = false;
    // Put back: nothing chosen meanwhile is reapplied by the read-back.
    s.touched.clear();
    s.words.value = s.was?.max_words ?? "";
  }
  d.notify();
}

/**
 * The edits that differ from the last values read, and whether that read
 * confirms them as the server's NOW (true: a fresh read stands, they are not
 * stored; false: the last read failed or one is on its way, they are only the
 * last known values).
 */
export function settingsUnsaved(d: Desk): [boolean, [string, string][]] | undefined {
  const s = d.boards.settings;
  const draft = settingsDraft(d);
  if (s === undefined || draft === undefined || s.was === undefined) return undefined;
  const list = unsaved(draft, s.was);
  const confirmed = s.unread === undefined && !s.reading && !s.saving;
  return list.length === 0 ? undefined : [confirmed, list];
}

/** The projects now: settings of one no longer listed go; else they are read again (a resync; the edits stay). */
export function retainSettings(d: Desk): void {
  // Settings kept aside: a project left takes them; the others stay (finding the projects again
  // reconnects the event stream, not the commands: their saves' answers still come).
  for (const p of [...d.boards.settingsAside.keys()])
    if (!d.projects.some(([id]) => id === p)) d.boards.settingsAside.delete(p);
  const s = d.boards.settings;
  if (s === undefined) return;
  if (!d.projects.some(([id]) => id === s.project)) {
    d.boards.settings = undefined;
    if (d.pane.pane === "settings") d.pane = { pane: "for_you" };
    // A save's read-back on its way is that read (another would replace the one it answers).
  } else if (!s.saving && !s.readBack) readSettings(d);
}
