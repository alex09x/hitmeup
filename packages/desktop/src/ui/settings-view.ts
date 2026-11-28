/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How a project's settings are drawn (crates/hitmeup-desktop src/
// settings_view.rs): the sections on the left (and the person's own: You,
// Appearance, Servers); "Messages and files" (retention, the style of agent
// messages) with Cancel and Save. Members, Agents and Invites are in
// members-view.ts.

import {
  lifetimeLabel,
  lifetimes,
  locales,
  type Messages,
  MODES,
} from "@hitmeup/desktop-core/src/settings.ts";
import type { Desk } from "./desk.ts";
import { showAppearance } from "./desk-appearance.ts";
import { showServers } from "./desk-servers.ts";
import {
  cancelSettings,
  editSettings,
  type Section,
  saveSettings,
  setSection,
  settingsDraft,
  settingsMayEdit,
  settingsUnsaved,
  WAIT_FOR_READ,
} from "./desk-settings.ts";
import { showYou } from "./desk-you.ts";
import { h } from "./dom.ts";
import { agentsSection, invitesSection, membersSection } from "./members-view.ts";
import { card, note, pill, said } from "./you-view.ts";

const SECTIONS: [Section, string][] = [
  ["members", "Members"],
  ["agents", "Agents"],
  ["messages", "Messages and files"],
  ["invites", "Invites"],
];

const semibold = (doc: Document, text: string) => h(doc, "div", { class: "semibold" }, text);

function lifetimePills(
  d: Desk,
  field: "messages" | "files",
  now: string,
  cur: string,
): HTMLElement {
  return h(
    d.doc,
    "div",
    { class: "row wrap" },
    ...lifetimes(cur).map((v) =>
      pill(d.doc, `${field}-${v}`, lifetimeLabel(v), v === now, () => editSettings(d, field, v)),
    ),
  );
}

function unsavedBox(d: Desk): HTMLElement | null {
  const doc = d.doc;
  const u = settingsUnsaved(d);
  if (u === undefined) return null;
  const [confirmed, pending] = u;
  // "Not stored" only when a fresh read confirms it; else only the last known values.
  const title = confirmed
    ? "Not stored: your changes above are not saved."
    : "Not confirmed yet: the server could not be read since; your changes may or may not be stored.";
  const says = confirmed ? "the server has" : "last known on the server:";
  return h(
    doc,
    "div",
    { class: "unsaved", test: "settings-unsaved" },
    h(doc, "div", { class: "bold" }, title),
    ...pending.map(([what, stored]) => note(doc, `${what}: ${says} ${stored}.`)),
  );
}

function styleCard(d: Desk, m: Messages, was: Messages): HTMLElement {
  const doc = d.doc;
  const s = d.boards.settings;
  const modes = MODES.map(([mode, label, says]) => {
    const p = pill(doc, `mode-${mode}`, label, m.mode === mode, () =>
      editSettings(d, "mode", mode),
    );
    p.append(note(doc, says));
    return p;
  });
  const langs = locales(was.locale).map(([t, l]) =>
    pill(doc, t === "" ? "locale-none" : `locale-${t}`, l, m.locale === t, () =>
      editSettings(d, "locale", t),
    ),
  );
  return card(
    doc,
    "Style of agent messages",
    note(
      doc,
      "Short sentences read faster. The check counts words per sentence in what agents write; quotes and code are skipped. People are never checked.",
    ),
    semibold(doc, "When a sentence is too long"),
    h(doc, "div", { class: "col" }, ...modes),
    semibold(doc, "Project language"),
    h(doc, "div", { class: "row wrap" }, ...langs),
    note(doc, 'Used when a message has no language of its own; "Not set" clears it.'),
    h(
      doc,
      "div",
      { class: "row" },
      semibold(doc, "Longest sentence"),
      s?.words ?? null,
      note(doc, "words"),
    ),
  );
}

function messagesSection(d: Desk): HTMLElement {
  const doc = d.doc;
  const s = d.boards.settings;
  const unread = s?.unread;
  const m = settingsDraft(d);
  const was = s?.was;
  if (m === undefined || was === undefined) {
    // Nothing read yet: why, or loading (asked again meanwhile).
    const first =
      unread === undefined
        ? note(doc, "Loading…")
        : said(doc, `${unread} Trying again.`, "settings-error");
    return card(doc, "Messages and files", first);
  }
  const retention = card(
    doc,
    "Retention",
    note(
      doc,
      "How long the project keeps messages and their files. A chat may only keep them for a shorter time. A pin keeps the message itself past these limits, but not its files (they follow the Files limit) and not a time limit the sender set on the message.",
    ),
    semibold(doc, "Messages"),
    lifetimePills(d, "messages", m.messages, was.messages),
    semibold(doc, "Files"),
    lifetimePills(d, "files", m.files, was.files),
  );
  const actions = h(
    doc,
    "div",
    { class: "row end" },
    said(doc, s?.note, "settings-note"),
    pill(doc, "settings-cancel", "Cancel", false, () => cancelSettings(d)),
    pill(doc, "settings-save", s?.saving ? "Saving…" : "Save", true, () => saveSettings(d)),
  );
  return h(
    doc,
    "div",
    { class: "col" },
    // Read before: shown with the edits, said not up to date.
    said(
      doc,
      unread === undefined ? undefined : `Not up to date; trying again. ${unread}`,
      "settings-stale",
    ),
    settingsMayEdit(d)
      ? null
      : note(doc, "Only the project's owners and admins change these.", "settings-readonly"),
    retention,
    styleCard(d, m, was),
    unsavedBox(d),
    // The wait for a read-back, on a line of its own above the buttons.
    said(doc, s?.waiting ? WAIT_FOR_READ : undefined, "settings-wait"),
    actions,
  );
}

const BODIES: Record<Section, (d: Desk) => HTMLElement> = {
  members: membersSection,
  agents: agentsSection,
  messages: messagesSection,
  invites: invitesSection,
};

/** The settings pane's body. */
export function settingsView(d: Desk): HTMLElement[] {
  const doc = d.doc;
  const s = d.boards.settings;
  if (s === undefined) return [];
  const nav = h(
    doc,
    "div",
    { class: "nav" },
    ...SECTIONS.map(([sec, label]) =>
      pill(doc, `section-${sec}`, label, sec === s.section, () => setSection(d, sec)),
    ),
    // The person's own, whatever the project (their own panes).
    pill(doc, "section-you", "You: devices and passkeys", false, () => showYou(d)),
    pill(doc, "section-appearance", "Appearance", false, () => showAppearance(d)),
    pill(doc, "section-servers", "Servers", false, () => showServers(d)),
  );
  return [
    h(
      doc,
      "div",
      { class: "settings", test: "settings-board" },
      nav,
      h(doc, "div", { class: "grow" }, BODIES[s.section](d)),
    ),
  ];
}
