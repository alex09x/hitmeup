/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How "jump anywhere" is drawn (crates/hitmeup-desktop src/jump_view.rs, the
// CommandK board): a card over the desk with the field, PEOPLE AND AGENTS,
// CHATS and MESSAGES ON THIS DEVICE (the part that matched in bold, the chosen
// line marked and scrolled into view), what is not there yet, and the keys. A
// click outside closes it; nothing behind it takes the mouse.

import { mode, type Range } from "@hitmeup/desktop-core/src/jump.ts";
import type { Desk } from "./desk.ts";
import { closeJump, jumpSelected, type Pick, pick, picks } from "./desk-jump.ts";
import { h } from "./dom.ts";

/** `text` with `mark` in bold. */
function marked(doc: Document, text: string, m: Range): HTMLElement {
  const ok = m.start >= 0 && m.end <= text.length && m.start <= m.end;
  const r = ok ? m : { start: 0, end: 0 };
  return h(
    doc,
    "span",
    { class: "title" },
    text.slice(0, r.start),
    h(doc, "strong", {}, text.slice(r.start, r.end)),
    text.slice(r.end),
  );
}

/** The section a line is shown under. */
function section(p: Pick): string {
  if (p.pick === "person") return "PEOPLE AND AGENTS";
  if (p.pick === "chat") return "CHATS";
  return "MESSAGES ON THIS DEVICE · only what this app has loaded";
}

function pickRow(d: Desk, i: number, p: Pick, chosen: boolean): HTMLElement {
  const doc = d.doc;
  let title: HTMLElement;
  let line: string;
  if (p.pick === "person") [title, line] = [marked(doc, p.hit.member.name, p.hit.mark), p.hit.line];
  else if (p.pick === "chat")
    [title, line] = [marked(doc, p.hit.row.label, p.hit.mark), p.hit.project];
  else [title, line] = [marked(doc, p.hit.text, p.hit.mark), p.hit.line];
  const row = h(
    doc,
    "div",
    { class: chosen ? "pick chosen" : "pick", test: `jump-${i}` },
    title,
    h(doc, "span", { class: "small dim" }, line),
  );
  row.addEventListener("click", () => pick(d, i));
  return row;
}

/** The card, while "jump anywhere" is open. */
export function jumpOverlay(d: Desk): HTMLElement | undefined {
  const j = d.jump;
  if (j === undefined) return undefined;
  const doc = d.doc;
  const query = j.input.text();
  const all = picks(d);
  const chosen = jumpSelected(d) ?? 0;
  const body: HTMLElement[] = [];
  let last: string | undefined;
  let chosenEl: HTMLElement | undefined;
  all.forEach((p, i) => {
    const s = section(p);
    if (s !== last) {
      body.push(h(doc, "div", { class: "label" }, s));
      last = s;
    }
    const row = pickRow(d, i, p, i === chosen);
    if (i === chosen) chosenEl = row;
    body.push(row);
  });
  const [m, rest] = mode(query);
  const note = (t: string) => h(doc, "div", { class: "small muted note" }, t);
  if (m === "commands")
    body.push(h(doc, "div", { class: "label" }, "COMMANDS"), note("No commands yet."));
  else if (rest.trim() !== "") {
    if (all.length === 0) body.push(note("Nothing found."));
    if (m === "all") body.push(note("Search all history on the server: not available yet."));
  }
  const list = h(doc, "div", { class: "jump-list", test: "jump-list" }, ...body);
  const card = h(
    doc,
    "div",
    { class: "jump", test: "jump" },
    h(
      doc,
      "div",
      { class: "jump-field" },
      j.input.el,
      h(doc, "span", { class: "small dim" }, "esc"),
    ),
    list,
    h(
      doc,
      "div",
      { class: "small muted keys" },
      "↑↓ move · ↵ open · esc close (focus returns where it was) · # chats · @ people and agents · > commands",
    ),
  );
  // A click on the card is the card's (not "outside").
  card.addEventListener("mousedown", (e) => e.stopPropagation());
  const scrim = h(doc, "div", { class: "scrim", test: "jump-scrim" }, card);
  scrim.addEventListener("mousedown", () => closeJump(d));
  // The chosen line is kept in view.
  queueMicrotask(() => chosenEl?.scrollIntoView?.({ block: "nearest" }));
  return scrim;
}
