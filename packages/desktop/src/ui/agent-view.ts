/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How a DM with an agent is drawn (crates/hitmeup-desktop src/
// agent_view.rs, and paused_notice of states_view.rs): the side panel with
// the agent's profile link, its pause (and Resume for its owner or an
// admin), THIS REQUEST (the viewer's newest message as its trace tells it)
// and DEVICES (the agent's, last seen; its owner or an admin only).

import type { Desk } from "./desk.ts";
import {
  agentOfOpen,
  dmDevices,
  dmPaused,
  requestPanel,
  resumeFromDm,
  resuming,
} from "./desk-agent.ts";
import { showProfile } from "./desk-profile.ts";
import { button, h } from "./dom.ts";

const heading = (doc: Document, text: string) => h(doc, "div", { class: "heading" }, text);
const note = (doc: Document, text: string, test?: string) =>
  h(doc, "div", { class: "muted small", test }, text);

/** The agent is paused: what that means, and Resume for its owner or an admin. */
function pausedNotice(d: Desk): HTMLElement | null {
  const doc = d.doc;
  const p = dmPaused(d);
  if (p === undefined) return null;
  const [name, may, stale] = p;
  // Not read now: the pause is only the last known.
  const title = stale === undefined ? `${name} · paused` : `${name} · paused when last read`;
  return h(
    doc,
    "div",
    { class: "service", test: "agent-paused" },
    h(doc, "div", { class: "bold" }, title),
    stale === undefined
      ? null
      : note(doc, `Not confirmed now: ${stale} Reading it again.`, "agent-paused-stale"),
    note(
      doc,
      `${name} gets no new work and can't sign in. Requests wait for it; they go out when it is resumed.`,
    ),
    may ? resume(d, name) : null,
  );
}

/** Resume, or that it is on its way (a disabled button: asked once). */
function resume(d: Desk, name: string): HTMLElement {
  if (resuming(d)) {
    // Pending, yet focusable (aria-disabled, a click does nothing): the keyboard keeps its place on it.
    const b = button(d.doc, "Resuming…", false, () => {}, "resume-agent");
    b.setAttribute("aria-disabled", "true");
    return b;
  }
  return button(d.doc, `Resume ${name}`, false, () => resumeFromDm(d), "resume-agent");
}

function requestPart(d: Desk, name: string): HTMLElement[] {
  const doc = d.doc;
  const r = requestPanel(d);
  const stale = d.boards.agent?.traceStale;
  // The first read failed: why, never "nothing traced".
  if (r === undefined && stale !== undefined)
    return [note(doc, `Could not read the trace; trying again. ${stale}`, "request-stale")];
  // The newest request's trace is on its way: neither "nothing traced" nor an earlier one's.
  const a = d.boards.agent;
  if (r === undefined && a?.subject !== undefined && a.inFlight)
    return [note(doc, "Loading…", "request-loading")];
  if (r === undefined)
    return [note(doc, `Nothing you sent to ${name} is traced here yet.`, "no-request")];
  return [
    // A failed read: the trace shown is only the last known.
    ...(stale === undefined
      ? []
      : [note(doc, `Not up to date; trying again. ${stale}`, "request-stale")]),
    h(doc, "div", { class: "semibold", test: "request-title" }, r.title),
    ...r.lines.map(([label, value]) =>
      h(
        doc,
        "div",
        { class: "row between", test: `request-${label}` },
        h(doc, "div", { class: "muted" }, label),
        h(doc, "div", {}, value),
      ),
    ),
    note(
      doc,
      "Acknowledged means the agent finished handling this delivery. It does not confirm the result.",
    ),
  ];
}

function devicesPart(d: Desk): HTMLElement[] {
  const doc = d.doc;
  const r = dmDevices(d);
  if (r === undefined) return [note(doc, "Loading…", "dm-devices-loading")];
  if (!r.ok) return [note(doc, r.why, "dm-devices-why")];
  if (r.value.length === 0) return [note(doc, "No device enrolled.")];
  return r.value.map((v) =>
    h(
      doc,
      "div",
      { class: "device", test: `device-${v.name}` },
      h(doc, "span", { class: v.recent ? "dot on" : "dot" }),
      h(doc, "div", { class: "grow" }, v.name),
      h(doc, "div", { class: "dim small" }, v.seen),
    ),
  );
}

/** The side panel, when a DM with an agent is open. */
export function agentPanel(d: Desk): HTMLElement | undefined {
  const open = agentOfOpen(d);
  const a = d.boards.agent;
  if (open === undefined || a === undefined) return undefined;
  const doc = d.doc;
  const name = open[1];
  const profile = h(
    doc,
    "button",
    {
      class: "link",
      type: "button",
      test: "Profile",
      on: { click: () => showProfile(d, a.key[0], a.agent) },
    },
    `${name}'s profile`,
  );
  // The fields and the devices scroll under the profile link: a long device list stays reachable.
  const scroll = h(
    doc,
    "div",
    { class: "scroll" },
    pausedNotice(d),
    heading(doc, "THIS REQUEST"),
    ...requestPart(d, name),
    heading(doc, "DEVICES"),
    ...devicesPart(d),
    note(doc, "Being seen is not proof that a model can be woken."),
  );
  // A narrow window draws the panel as a strip with this button; it opens the panel over the transcript.
  const toggle = h(
    doc,
    "button",
    {
      class: "panel-toggle",
      type: "button",
      test: "agent-panel-toggle",
      "aria-expanded": a.panelOpen ? "true" : "false",
      title: a.panelOpen ? "Close the panel" : `${name}: this request and its devices`,
      on: {
        click: () => {
          a.panelOpen = !a.panelOpen;
          d.notify();
        },
      },
    },
    a.panelOpen ? "›" : "‹",
  );
  return h(
    doc,
    "aside",
    { class: a.panelOpen ? "agent-panel open" : "agent-panel", test: "agent-panel" },
    toggle,
    profile,
    scroll,
  );
}
