/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How an agent's profile is drawn (crates/hitmeup-desktop src/
// profile_view.rs): who it is, Message, and for its owner or an admin Pause
// or Resume; HOW IT RUNS; WHAT IT MAY DO with the note that it is an upper
// bound; ROLES; DEVICES with Revoke (asked once, then done) for its owner or
// an admin, or why they are not shown.

import type { Desk } from "./desk.ts";
import {
  cancelRevoke,
  mayAct,
  messageAgent,
  pauseOrResume,
  profile,
  profileRuns,
  revoke,
  shownDevices,
} from "./desk-profile.ts";
import { button, h } from "./dom.ts";

const note = (doc: Document, text: string, test?: string) =>
  h(doc, "div", { class: "muted small", test }, text);

const card = (doc: Document, title: string, test: string, ...children: (HTMLElement | null)[]) =>
  h(doc, "div", { class: "card", test }, h(doc, "div", { class: "heading" }, title), ...children);

/** HOW IT RUNS: its state, for its owner where and how, and who may wake it. */
function runsCard(d: Desk): HTMLElement | null {
  const doc = d.doc;
  const r = profileRuns(d);
  if (r === undefined) return null;
  const line = (k: string, v: string) =>
    h(
      doc,
      "div",
      { class: "row" },
      h(doc, "div", { class: "muted key" }, k),
      h(doc, "div", { class: "grow" }, v),
    );
  return card(
    doc,
    "HOW IT RUNS",
    "runs",
    h(doc, "div", { class: r.live ? "tint" : "pink", test: "runs-state" }, r.state),
    ...r.details.map(([k, v]) => line(k, v)),
    line("Woken by", r.wake),
    note(
      doc,
      "As its runner last said. What runs is decided on that machine, by its owner's policy file; nothing here changes it.",
    ),
  );
}

function devicesCard(d: Desk, mine: boolean): HTMLElement {
  const doc = d.doc;
  const r = shownDevices(d);
  const asked = d.boards.profile?.confirm;
  let rows: HTMLElement[];
  if (r === undefined) rows = [note(doc, "Loading…")];
  else if (!r.ok) rows = [note(doc, r.why, "profile-devices-why")];
  else if (r.value.length === 0) rows = [note(doc, "No device enrolled.")];
  else
    rows = r.value.map((v) =>
      h(
        doc,
        "div",
        { class: "row", test: `profile-device-${v.id}` },
        h(doc, "div", { class: "name" }, v.name),
        h(doc, "div", { class: "muted grow" }, v.key),
        h(doc, "div", { class: "muted" }, v.seen),
        mine
          ? button(
              doc,
              asked === v.id ? "Revoke now" : "Revoke",
              false,
              () => revoke(d, v.id),
              `revoke-${v.id}`,
            )
          : null,
        mine && asked === v.id
          ? button(doc, "Keep", false, () => cancelRevoke(d), "cancel-revoke")
          : null,
      ),
    );
  return card(
    doc,
    "DEVICES",
    "profile-devices",
    ...rows,
    note(
      doc,
      "A device being seen means its process talks to the server; it is not proof a model can be woken.",
    ),
  );
}

/** The profile pane's body. */
export function profileView(d: Desk): HTMLElement[] {
  const doc = d.doc;
  const v = profile(d);
  if (v === undefined) return [note(doc, "Loading…", "profile-loading")];
  if (!v.ok) return [note(doc, v.why, "profile-why")];
  const p = v.value;
  const mine = mayAct(d);
  const stale = d.boards.profile?.stale;
  const head = h(
    doc,
    "div",
    { class: "row between", test: "profile-head" },
    h(
      doc,
      "div",
      { class: "col" },
      h(doc, "div", { class: "profile-name" }, p.name),
      h(doc, "div", { class: "muted" }, p.line),
      p.paused
        ? h(
            doc,
            "div",
            { class: "pink", test: "profile-paused" },
            "Paused: it gets nothing until resumed.",
          )
        : null,
    ),
    h(
      doc,
      "div",
      { class: "row" },
      button(doc, "Message", true, () => messageAgent(d), "Message"),
      mine
        ? button(
            doc,
            p.paused ? "Resume" : "Pause",
            false,
            () => pauseOrResume(d),
            p.paused ? "Resume" : "Pause",
          )
        : null,
    ),
  );
  const may = card(
    doc,
    "WHAT IT MAY DO",
    "may",
    ...p.may.map(([said, on]) =>
      h(
        doc,
        "div",
        { class: "row between" },
        h(doc, "div", {}, said),
        h(doc, "div", { class: on ? "tint" : "dim" }, on ? "on" : "off"),
      ),
    ),
    note(
      doc,
      `An upper bound. What ${p.name} can do in a chat is also limited by its seats there and, for each session or token, by that credential's scope.`,
    ),
  );
  const roles = card(
    doc,
    "ROLES",
    "roles",
    p.roles.length === 0
      ? note(doc, "No roles.")
      : h(
          doc,
          "div",
          { class: "row wrap" },
          ...p.roles.map((r) => h(doc, "span", { class: "chip" }, r)),
        ),
  );
  const parts = [
    head,
    stale === undefined
      ? null
      : h(
          doc,
          "div",
          { class: "pink", test: "profile-stale" },
          `Not up to date; trying again. ${stale}`,
        ),
    runsCard(d),
    h(doc, "div", { class: "row" }, may, roles),
    devicesCard(d, mine),
  ];
  return parts.filter((x): x is HTMLElement => x !== null);
}
