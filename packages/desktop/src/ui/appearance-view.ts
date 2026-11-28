/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How Appearance is drawn (crates/hitmeup-desktop src/appearance_view.rs):
// three choices, each with a small preview of its surfaces, the chosen one
// marked; why a choice was not kept, if so.

import { ALL, type Appearance, label } from "@hitmeup/desktop-core/src/appearance.ts";
import type { Desk } from "./desk.ts";
import { chooseAppearance, showAppearance } from "./desk-appearance.ts";
import { h } from "./dom.ts";

/** A link to Appearance from another pane. */
export const link = (d: Desk, test: string) =>
  h(
    d.doc,
    "button",
    { class: "link", type: "button", test, on: { click: () => showAppearance(d) } },
    "Appearance: dark, light or as the system",
  );

/** A preview in fixed colours (it shows the choice, whatever is drawn now): rail, sidebar, main, ink, pink. */
function preview(doc: Document, c: [string, string, string, string, string]): HTMLElement {
  const [rail, side, main, ink, pink] = c;
  const line = (w: number, colour: string) =>
    h(doc, "div", { style: `height:5px;width:${w}px;border-radius:3px;background:${colour}` });
  return h(
    doc,
    "div",
    {
      class: "preview",
      style: "width:132px;height:78px;display:flex;border-radius:8px;overflow:hidden",
    },
    h(doc, "div", { style: `width:16px;background:${rail}` }),
    h(doc, "div", { style: `width:36px;background:${side}` }),
    h(
      doc,
      "div",
      { style: `flex:1;background:${main};display:flex;flex-direction:column;gap:6px;padding:8px` },
      line(56, ink),
      line(40, ink),
      line(48, pink),
    ),
  );
}

const DARK: [string, string, string, string, string] = [
  "#0A0C0F",
  "#12151B",
  "#0E1014",
  "#C3C8D2",
  "#FF5FA2",
];
const LIGHT: [string, string, string, string, string] = [
  "#ECEEF2",
  "#FFFFFF",
  "#F6F7F9",
  "#3A404C",
  "#C2255C",
];

function previews(doc: Document, a: Appearance): HTMLElement {
  if (a === "dark") return h(doc, "div", {}, preview(doc, DARK));
  if (a === "light") return h(doc, "div", {}, preview(doc, LIGHT));
  return h(doc, "div", { style: "display:flex;gap:6px" }, preview(doc, DARK), preview(doc, LIGHT));
}

/** The Appearance pane's body. */
export function appearanceView(d: Desk): HTMLElement[] {
  const doc = d.doc;
  const s = d.boards.appearance;
  const now = s.chosen;
  // The pane is drawn anew: the choice that held the focus keeps it in its new button; after a
  // choice whose button lost it (the redraw ran first), that choice's button takes it back.
  const active = doc.activeElement as HTMLElement | null;
  const held = active?.dataset?.test?.startsWith("appearance-")
    ? active.dataset.test.slice(11)
    : undefined;
  const lost = active === null || active === doc.body || !active.isConnected;
  const target = held ?? (lost ? s.focus : undefined);
  const choices = ALL.map((a) => {
    const [name, says] = label(a);
    const on = a === now;
    // A native button: Tab and Enter choose it; aria-pressed says which one is chosen.
    const b = h(
      doc,
      "button",
      {
        class: on ? "choice on" : "choice",
        type: "button",
        test: `appearance-${a}`,
        "aria-pressed": on ? "true" : "false",
        on: { click: () => chooseAppearance(d, a) },
      },
      previews(doc, a),
      h(
        doc,
        "div",
        { class: "col" },
        h(doc, "div", { class: "bold" }, on ? `${name} ✓` : name),
        h(doc, "div", { class: "muted" }, says),
      ),
    );
    if (target === a) d.focusNext = b;
    return b;
  });
  const note = d.boards.appearance.note;
  return [
    h(
      doc,
      "div",
      { class: "board", test: "appearance" },
      h(doc, "div", { class: "muted" }, "Kept on this device; it changes at once."),
      ...choices,
      note === undefined ? null : h(doc, "div", { class: "pink", test: "appearance-note" }, note),
    ),
  ];
}
