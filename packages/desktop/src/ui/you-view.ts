/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How "You" is drawn (crates/hitmeup-desktop src/settings_you_view.rs): the
// account's devices (this one marked) with Revoke and its passkeys with
// Remove (asked once); what the last action did; the links to Appearance and
// Servers. The pills, cards and two-step Remove are shared with Members.

import { link } from "./appearance-view.ts";
import type { Desk } from "./desk.ts";
import { showServers } from "./desk-servers.ts";
import { keepMine, removePasskey, revokeMyDevice, yours } from "./desk-you.ts";
import { h } from "./dom.ts";

/** A small choice: on when it is the current one. */
export const pill = (doc: Document, test: string, label: string, on: boolean, click: () => void) =>
  h(doc, "button", { class: on ? "pill on" : "pill", test, type: "button", on: { click } }, label);

/** A card with its title. */
export const card = (doc: Document, title: string, ...children: (HTMLElement | null)[]) =>
  h(doc, "div", { class: "card" }, h(doc, "div", { class: "bold" }, title), ...children);

export const note = (doc: Document, text: string, test?: string) =>
  h(doc, "div", { class: "muted small", test }, text);

/** A line said in pink (what an action did, why something failed). */
export const said = (doc: Document, text: string | undefined, test?: string) =>
  text === undefined ? null : h(doc, "div", { class: "pink", test }, text);

/** A two-step removal: `label`, then `now` and Keep, for `key` (`device:<id>`, `member:<id>`). */
export function removeButton(
  doc: Document,
  key: string,
  asked: boolean,
  label: string,
  now: string,
  go: () => void,
  keep: () => void,
): HTMLElement {
  return h(
    doc,
    "div",
    { class: "row" },
    pill(doc, `remove-${key}`, asked ? now : label, false, go),
    asked ? pill(doc, "keep", "Keep", false, keep) : null,
  );
}

function youSection(d: Desk): HTMLElement {
  const doc = d.doc;
  const title = "Devices and passkeys";
  const lists = yours(d);
  if (lists === undefined) return card(doc, title, note(doc, "Loading…"));
  if (!lists.ok) return card(doc, title, said(doc, `${lists.why} Trying again.`, "you-error"));
  const s = d.boards.you;
  const [devices, keys] = lists.value;
  const remove = (key: string, label: string, now: string, go: () => void) =>
    removeButton(doc, key, s.confirm === key, label, now, go, () => keepMine(d));
  const deviceRows = devices.map((v) =>
    h(
      doc,
      "div",
      { class: "row", test: `device-${v.id}` },
      h(doc, "div", { class: "name" }, v.current ? `${v.name} (this device)` : v.name),
      h(doc, "div", { class: "muted" }, v.kind),
      h(doc, "div", { class: "muted grow" }, v.seen),
      remove(`device:${v.id}`, "Revoke", v.current ? "Sign out now" : "Revoke now", () =>
        revokeMyDevice(d, v.id),
      ),
    ),
  );
  const keyRows = keys.map((k) =>
    h(
      doc,
      "div",
      { class: "row", test: `passkey-${k.id}` },
      h(doc, "div", { class: "name" }, k.name),
      h(doc, "div", { class: "muted grow" }, k.used),
      remove(`passkey:${k.id}`, "Remove", "Remove now", () => removePasskey(d, k.id)),
    ),
  );
  return card(
    doc,
    title,
    said(
      doc,
      s.stale === undefined ? undefined : `Not up to date; trying again. ${s.stale}`,
      "you-stale",
    ),
    h(doc, "div", { class: "semibold" }, "Devices"),
    ...deviceRows,
    note(
      doc,
      "Revoking a device ends its sign-in at once. Revoking this device signs this app out.",
    ),
    h(doc, "div", { class: "semibold" }, "Passkeys"),
    ...keyRows,
    said(doc, s.done, "you-done"),
  );
}

/** The "You" pane's body: the lists, then Appearance and Servers (the person's too, reached here without a project). */
export function youView(d: Desk): HTMLElement[] {
  const doc = d.doc;
  return [
    h(doc, "div", { class: "board", test: "you-board" }, youSection(d)),
    link(d, "you-appearance"),
    h(
      doc,
      "button",
      { class: "link", type: "button", test: "you-servers", on: { click: () => showServers(d) } },
      "Servers: the server and its CA file",
    ),
  ];
}
