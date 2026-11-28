/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How a message's menu is drawn (crates/hitmeup-desktop src/menu_view.rs, the
// Interactions board): "⋯" on each message, its menu under it; the trace card
// (recipient, delivery, state); what the next message answers, above the
// composer.

import {
  itemId,
  itemLabel,
  items,
  traceRows,
  traceTitle,
} from "@hitmeup/desktop-core/src/message-menu.ts";
import type { MessageRow } from "@hitmeup/desktop-core/src/present.ts";
import type { Desk } from "./desk.ts";
import { closeTrace, menuItem, menuNote, menuOpen, menuTrace, toggleMenu } from "./desk-menu.ts";
import { cancelReply, replying } from "./desk-reply.ts";
import { collectionOf } from "./desk-results.ts";
import { message } from "./desk-rows.ts";
import { composer } from "./desk-send.ts";
import { h } from "./dom.ts";

const small = (doc: Document, text: string) => h(doc, "div", { class: "small muted" }, text);

const chatRef = (d: Desk) => (d.pane.pane === "chat" ? d.pane.row.reference : "");

/** Message `m` of the open chat, with its "⋯" and, when open, its menu. */
export function messageRow(d: Desk, m: MessageRow): HTMLElement {
  const doc = d.doc;
  const dots = h(
    doc,
    "button",
    { class: "dots", test: `msg-menu-${m.id}`, type: "button", title: "More" },
    "⋯",
  );
  dots.addEventListener("click", () => toggleMenu(d, m.id));
  const open = menuOpen(d) === m.id;
  return h(
    doc,
    "div",
    { class: "message-row" },
    h(doc, "div", { class: "line" }, message(d, m), dots),
    open ? menuList(d, m) : null,
  );
}

function menuList(d: Desk, m: MessageRow): HTMLElement {
  const doc = d.doc;
  const busy = d.menu.pin !== undefined;
  const list = items(m, d.me, collectionOf(d, m.id) !== undefined).map((item) => {
    const [label, quiet] = itemLabel(item, chatRef(d));
    // While a pin is on its way, Pin says so.
    const waits = busy && item.item === "pin";
    const note = waits ? "a pin is on its way" : quiet;
    const b = h(
      doc,
      "button",
      { class: waits ? "menu-item dim" : "menu-item", test: itemId(item), type: "button" },
      h(doc, "span", {}, label),
      note === undefined ? null : small(doc, note),
    );
    b.addEventListener("click", () => {
      menuItem(d, item, m);
      // Reply: what is typed next goes to the composer.
      if (item.item === "reply") d.focusNext = composer(d)?.el;
    });
    return b;
  });
  return h(doc, "div", { class: "msg-menu", test: "msg-menu" }, ...list);
}

/** The trace asked from a menu, for the open chat. */
export function traceCard(d: Desk): HTMLElement | undefined {
  const t = menuTrace(d);
  if (t === undefined) return undefined;
  const doc = d.doc;
  let body: HTMLElement;
  if (t.result === undefined) body = small(doc, "Reading…");
  else if (!t.result.ok) body = h(doc, "div", { class: "pink" }, t.result.why);
  else {
    const row = (cells: string[], head: boolean) =>
      h(
        doc,
        "tr",
        { class: head ? "muted" : undefined },
        ...cells.map((c) => h(doc, head ? "th" : "td", {}, c)),
      );
    body = h(
      doc,
      "table",
      { class: "trace" },
      row(["Recipient", "Delivery", "State"], true),
      ...traceRows(t.result.value, d.offsetMin).map((r) => row(r, false)),
    );
  }
  const close = h(doc, "button", { class: "x", test: "trace-close", type: "button" }, "✕");
  close.addEventListener("click", () => closeTrace(d));
  return h(
    doc,
    "div",
    { class: "card", test: "msg-trace" },
    h(
      doc,
      "div",
      { class: "row spread" },
      h(doc, "div", { class: "bold" }, `TRACE · ${traceTitle(t.sender, t.message, chatRef(d))}`),
      close,
    ),
    body,
    small(
      doc,
      "The trace is shown to the sender, the sending agent's owner, or an auditor; pins keep the message past retention, not its files.",
    ),
  );
}

/** What the last menu action became (pinned, copied, or why not). */
export function menuNoteLine(d: Desk): HTMLElement | undefined {
  const n = menuNote(d);
  if (n === undefined) return undefined;
  const bad = n.startsWith("Not") || n.includes("stopped");
  return h(d.doc, "div", { class: bad ? "pink" : "muted", test: "menu-note" }, n);
}

/** Above the composer: the message the next one answers, and ✕. */
export function replyStrip(d: Desk): HTMLElement | undefined {
  const what = replying(d);
  if (what === undefined) return undefined;
  const doc = d.doc;
  const x = h(doc, "button", { class: "x", test: "reply-cancel", type: "button" }, "✕");
  x.addEventListener("click", () => {
    cancelReply(d);
    // Typing goes on in the composer.
    d.focusNext = composer(d)?.el;
  });
  return h(
    doc,
    "div",
    { class: "row spread", test: "replying" },
    small(doc, `Replying in thread to ${what}`),
    x,
  );
}
