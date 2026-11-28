/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The desk's rows (crates/hitmeup-desktop src/desk_rows.rs and md_view.rs): a
// message with its small Markdown drawn (paragraphs, headings, list items, code
// blocks, bold and `code` in a line), a thing for you with "Done for me", and
// an outbox entry with its state and actions.

import { blocks, previewText, type Span } from "@hitmeup/desktop-core/src/markdown.ts";
import type { MessageRow } from "@hitmeup/desktop-core/src/present.ts";
import type { Entry, ForYou } from "@hitmeup/desktop-core/src/view.ts";
import type { Desk } from "./desk.ts";
import { backToDraft, describe, entryLostFiles, outboxAction } from "./desk-outbox.ts";
import { button, h } from "./dom.ts";

/** A small outlined button named `test`. */
export function chip(
  doc: Document,
  test: string,
  label: string,
  onClick: () => void,
): HTMLButtonElement {
  return button(doc, label, false, onClick, test);
}

/** One line of spans, its marks drawn. */
function line(doc: Document, spans: readonly Span[]): HTMLElement {
  const el = h(doc, "span", {});
  for (const s of spans) {
    if (s.code) el.append(h(doc, "code", { class: s.bold ? "bold" : undefined }, s.text));
    else if (s.bold) el.append(h(doc, "strong", {}, s.text));
    else el.append(s.text);
  }
  return el;
}

/** Message text `body` as elements. */
export function mdBody(doc: Document, text: string): HTMLElement[] {
  return blocks(text).map((b) => {
    if (b.block === "para") return h(doc, "p", { class: "md-para" }, line(doc, b.spans));
    if (b.block === "heading") return h(doc, "p", { class: "md-heading" }, line(doc, b.spans));
    if (b.block === "item")
      return h(
        doc,
        "div",
        { class: "md-item" },
        h(doc, "span", { class: "muted" }, b.marker),
        line(doc, b.spans),
      );
    return h(doc, "pre", { class: "md-code", test: "md-code" }, b.text);
  });
}

/** Message `m` as a transcript row. */
export function message(d: Desk, m: MessageRow): HTMLElement {
  const doc = d.doc;
  const badge =
    m.badge === null
      ? null
      : h(doc, "span", { class: m.badge === "service" ? "badge service" : "badge" }, m.badge);
  const head = h(
    doc,
    "div",
    { class: "head" },
    h(doc, "span", { class: "bold" }, m.sender),
    badge,
    h(doc, "span", { class: "dim small" }, m.time),
    // Where it came from (the AgentDM board): session, hop.
    m.trail === "" ? null : h(doc, "span", { class: "dim small" }, m.trail),
  );
  const files = m.files.map(([name, size, kept]) =>
    h(
      doc,
      "div",
      { class: kept ? "file" : "file dim" },
      `${name} · ${size}${kept ? "" : " · no longer kept"}`,
    ),
  );
  // Its small Markdown drawn; a tombstone as written.
  const body = h(
    doc,
    "div",
    { class: m.deleted ? "body dim" : "body" },
    ...(m.deleted ? [m.body] : mdBody(doc, m.body)),
  );
  const reply =
    m.reply === null
      ? null
      : h(doc, "div", { class: "small muted", test: `reply-line-${m.id}` }, `↳ ${m.reply}`);
  return h(
    doc,
    "div",
    { class: m.for_you ? "message for-you" : "message", test: `message-${m.id}` },
    h(doc, "div", { class: m.shape === "round" ? "avatar round" : "avatar" }, m.initial),
    h(doc, "div", { class: "content" }, head, reply, body, ...files),
  );
}

/** The things for you, and what is said when there are none. */
export function forYouView(d: Desk, empty: () => HTMLElement): HTMLElement[] {
  const doc = d.doc;
  const rows = d.forYou();
  const out: HTMLElement[] = rows.map((f: ForYou, i) =>
    h(
      doc,
      "div",
      { class: "for-you-row" },
      h(
        doc,
        "div",
        { class: "content" },
        h(doc, "div", { class: "bold" }, `${f.from ?? ""} · ${f.chat}`),
        previewText(f.preview),
      ),
      chip(doc, `done-${i}`, "Done for me", () => d.done(f)),
    ),
  );
  if (rows.length === 0 && !d.forYouMore()) out.push(empty());
  // Said where the work is, not only in the status line.
  if (d.forYouMore())
    out.push(
      h(
        doc,
        "div",
        { class: "small muted", test: "for-you-more" },
        "More things for you wait on the server; they come in as these are done.",
      ),
    );
  return out;
}

/** An outbox entry: its text, where it goes, its state, its actions. */
export function outboxRow(d: Desk, e: Entry): HTMLElement {
  const doc = d.doc;
  const [state, actions] = describe(e);
  const req = (e.request ?? {}) as { body?: unknown; chat?: unknown };
  const project = d.projects.find(([id]) => id === e.project)?.[1] ?? e.project;
  const to = `to ${typeof req.chat === "string" ? req.chat : "?"} in ${project}`;
  const buttons = actions.map(([label, a]) =>
    chip(doc, `outbox-${label}-${e.id}`, label, () => outboxAction(d, a)),
  );
  // Its files are gone on the server: back to the draft to attach them again.
  if (entryLostFiles(e))
    buttons.push(chip(doc, `outbox-redraft-${e.id}`, "Back to the draft", () => backToDraft(d, e)));
  return h(
    doc,
    "div",
    { class: "outbox-row", test: `outbox-${e.id}` },
    h(
      doc,
      "div",
      { class: "content" },
      h(doc, "div", { class: "soft" }, typeof req.body === "string" ? req.body : ""),
      h(doc, "div", { class: "dim tiny" }, to),
      h(doc, "div", { class: "pink small" }, state),
    ),
    h(doc, "div", { class: "row" }, ...buttons),
  );
}
