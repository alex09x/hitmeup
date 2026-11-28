/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How the Projects board is drawn (crates/hitmeup-desktop src/
// projects_view.rs): Join with an invite and New project (with their form),
// the search and the order and view toggles, the cards (or a dense list)
// with their stars, and the note that projects are separate worlds.

import type { Card, Order } from "@hitmeup/desktop-core/src/projects-board.ts";
import type { Desk } from "./desk.ts";
import {
  openForm,
  projectCards,
  queryInput,
  setDense,
  setOrder,
  submitForm,
  toggleFavorite,
} from "./desk-projects.ts";
import { h } from "./dom.ts";
import { pill, said } from "./you-view.ts";

const ACCENTS = ["tint", "violet", "amber"];

/** A project's accent, the same each time. */
function accent(id: string): string {
  let n = 0;
  for (const b of new TextEncoder().encode(id)) n = (Math.imul(n, 31) + b) >>> 0;
  return ACCENTS[n % 3] ?? "tint";
}

function badge(doc: Document, c: Card): HTMLElement | null {
  if (c.for_you <= 0) return null;
  return h(
    doc,
    "span",
    { class: "badge pink", test: `for-you-${c.id}` },
    `${c.for_you}${c.more ? "+" : ""} for you`,
  );
}

function star(d: Desk, c: Card): HTMLElement {
  return h(
    d.doc,
    "button",
    {
      class: c.favorite ? "star on" : "star",
      test: `star-${c.id}`,
      type: "button",
      on: {
        click: (e) => {
          // The star only: never the card under it.
          e.stopPropagation();
          void toggleFavorite(d, c.id);
        },
      },
    },
    c.favorite ? "★" : "☆",
  );
}

function card(d: Desk, c: Card): HTMLElement {
  const doc = d.doc;
  const initial = (c.name[0] ?? "?").toUpperCase();
  return h(
    doc,
    "div",
    {
      class: `project-card accent-${accent(c.id)}`,
      test: `card-${c.id}`,
      on: { click: () => d.chooseProject(c.id) },
    },
    h(
      doc,
      "div",
      { class: "row" },
      h(doc, "div", { class: "initial" }, initial),
      h(
        doc,
        "div",
        { class: "grow" },
        openButton(d, c),
        h(doc, "div", { class: "muted small" }, c.role),
      ),
      badge(doc, c),
    ),
    h(doc, "div", {}, c.counts),
    h(
      doc,
      "div",
      { class: "row" },
      h(doc, "div", { class: "muted small grow" }, c.last),
      star(d, c),
    ),
  );
}

/** The project's name as a native button: the card opens by keyboard too (the star beside it, never inside it). */
function openButton(d: Desk, c: Card, extra = ""): HTMLElement {
  return h(
    d.doc,
    "button",
    {
      class: `bold plain ${extra}`.trim(),
      type: "button",
      test: `open-${c.id}`,
      on: {
        click: (e) => {
          // The card's own click opens it once.
          e.stopPropagation();
          d.chooseProject(c.id);
        },
      },
    },
    c.name,
  );
}

function line(d: Desk, c: Card): HTMLElement {
  const doc = d.doc;
  return h(
    doc,
    "div",
    { class: "project-line", test: `card-${c.id}`, on: { click: () => d.chooseProject(c.id) } },
    openButton(d, c, "name"),
    h(doc, "div", { class: "muted" }, c.role),
    h(doc, "div", { class: "muted grow" }, c.last),
    badge(doc, c),
    star(d, c),
  );
}

function formRow(d: Desk): HTMLElement | null {
  const doc = d.doc;
  const s = d.boards.projects;
  const f = s.form;
  if (f === undefined) return null;
  const [label, go] =
    f.kind === "new_project" ? ["New project", "Create"] : ["Join with an invite", "Join"];
  return h(
    doc,
    "div",
    { class: "card", test: `form-${f.kind}` },
    h(doc, "div", { class: "bold" }, label),
    h(
      doc,
      "div",
      { class: "row" },
      h(doc, "div", { class: "grow" }, f.input),
      pill(doc, "form-go", s.asking ? "…" : go, true, () => submitForm(d, f.input.value)),
    ),
    said(doc, s.note, "board-note"),
  );
}

const ORDERS: [Order, string, string][] = [
  ["favorites", "★ Favorites", "order-favorites"],
  ["for_you", "For you first", "order-for-you"],
  ["all", "All", "order-all"],
];

/** The board's body. */
export function projectsView(d: Desk): HTMLElement[] {
  const doc = d.doc;
  const s = d.boards.projects;
  const head = h(
    doc,
    "div",
    { class: "row end" },
    pill(doc, "join", "Join with an invite", false, () => openForm(d, "join")),
    pill(doc, "new-project", "New project", true, () => openForm(d, "new_project")),
  );
  const tools = h(
    doc,
    "div",
    { class: "row" },
    h(doc, "div", { class: "grow" }, queryInput(d)),
    ...ORDERS.map(([o, label, test]) =>
      pill(doc, test, label, s.order === o, () => setOrder(d, o)),
    ),
    pill(doc, "view-cards", "Cards", !s.dense, () => setDense(d, false)),
    pill(doc, "view-dense", "Dense list", s.dense, () => setDense(d, true)),
  );
  const list = projectCards(d).map((c) => (s.dense ? line(d, c) : card(d, c)));
  const empty =
    list.length > 0
      ? null
      : h(
          doc,
          "div",
          { class: "muted", test: "projects-empty" },
          d.projects.length === 0 ? "No projects yet." : "No project has that in its name.",
        );
  const world = h(
    doc,
    "div",
    { class: "card" },
    h(doc, "div", { class: "bold" }, "Projects are separate worlds"),
    h(
      doc,
      "div",
      { class: "muted" },
      "Members, groups, agents and history stay inside one project. Linked projects can share a group later.",
    ),
  );
  // The note is said in the form when one is open, else under the tools.
  const parts = [
    head,
    formRow(d),
    tools,
    s.form === undefined ? said(doc, s.note, "board-note") : null,
    h(doc, "div", { class: s.dense ? "col" : "cards", test: "projects-list" }, ...list, empty),
    world,
  ];
  return parts.filter((x): x is HTMLElement => x !== null);
}
