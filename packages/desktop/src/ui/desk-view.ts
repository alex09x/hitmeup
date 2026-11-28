/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How the desk is drawn (crates/hitmeup-desktop src/desk_view.rs and
// desk_rail.rs, the Main board): the project rail, the chat sidebar (For you,
// GROUPS, DIRECT, who is signed in), and the main area (a chat's transcript,
// its outbox entries and its composer, the things for you, or another
// board). The whole desk is drawn again on each change; the composers are kept
// elements, so a draft, its caret and the focus stay as they were.

import { badge, type ChatRow } from "@hitmeup/desktop-core/src/present.ts";
import { attachButton, filesView, resultsBox } from "./attach-view.ts";
import { type Desk, sameKey } from "./desk.ts";
import { askBoard } from "./desk-board-link.ts";
import { openJump } from "./desk-jump.ts";
import { open } from "./desk-newdm.ts";
import { outboxAction, outboxLine, showOutbox, unsent, unsettled } from "./desk-outbox.ts";
import { forYouView, outboxRow } from "./desk-rows.ts";
import { keepScrolls, takeScrolls } from "./desk-scroll.ts";
import { composer, sendOpen } from "./desk-send.ts";
import { h, named } from "./dom.ts";
import { jumpOverlay } from "./jump-view.ts";
import { menuNoteLine, messageRow, replyStrip, traceCard } from "./menu-view.ts";
import { emptyChat, forYouUnread, nothingForYou, offlineBanner } from "./states-view.ts";

/** The first letter of `name`, upper case. */
export const initial = (name: string) => ([...name][0] ?? "?").toUpperCase();

const keyed = new WeakSet<Desk>();

function rail(d: Desk): HTMLElement {
  const doc = d.doc;
  const tool = (test: string, label: string, round: boolean, f: () => void) => {
    const b = h(
      doc,
      "button",
      { class: round ? "tool round" : "tool", test, type: "button" },
      label,
    );
    b.addEventListener("click", f);
    return b;
  };
  const items = d.projects.map(([id, name]) => {
    const b = h(
      doc,
      "button",
      {
        class: d.current === id ? "project current" : "project",
        test: `project-${id}`,
        type: "button",
        title: name,
      },
      initial(name),
    );
    b.addEventListener("click", () => d.chooseProject(id));
    return b;
  });
  return h(
    doc,
    "nav",
    { class: "rail", test: "rail" },
    // Every project (the Projects board).
    tool("all-projects", "▦", false, () => d.boards.show("projects")),
    // The person's own devices and passkeys, whatever the project.
    tool("you", initial(d.me), true, () => d.boards.show("you")),
    ...items,
  );
}

function chatRow(d: Desk, r: ChatRow): HTMLElement {
  const isOpen = d.pane.pane === "chat" && sameKey(d.pane.row.key, r.key);
  const b = badge(r);
  const row = h(
    d.doc,
    "div",
    { class: isOpen ? "chat open" : "chat", test: `chat-${r.key[1]}` },
    h(d.doc, "span", {}, r.label),
    b === undefined ? null : h(d.doc, "span", { class: "pink" }, b),
  );
  row.addEventListener("click", () => open(d, r));
  return row;
}

function footer(d: Desk): HTMLElement {
  const doc = d.doc;
  // Nothing is sent until the earlier sign-in's queue is here, unless the person gives that up.
  const takeover =
    d.takeover === undefined
      ? null
      : h(
          doc,
          "div",
          { class: "small pink" },
          d.takeover,
          h(
            doc,
            "button",
            {
              class: "btn",
              test: "takeover-give-up",
              type: "button",
              on: { click: () => outboxAction(d, { act: "give_up_takeover" }) },
            },
            "Give up",
          ),
        );
  // It opens every unsent message, wherever its chat is now.
  const l = outboxLine(d);
  const line =
    l === undefined
      ? null
      : h(
          doc,
          "div",
          { class: "small pink link", test: "outbox-line", on: { click: () => showOutbox(d) } },
          l,
        );
  return h(
    doc,
    "div",
    { class: "footer", test: "footer" },
    h(doc, "div", { class: "bold" }, d.me),
    h(doc, "div", { class: "small accent", test: "status" }, d.status),
    takeover,
    line,
  );
}

function sidebar(d: Desk): HTMLElement {
  const doc = d.doc;
  const sb = d.sidebar() ?? { groups: [], direct: [] };
  const name = d.project()?.[1] ?? "";
  return h(
    doc,
    "aside",
    { class: "sidebar" },
    h(
      doc,
      "div",
      { class: "sidebar-head" },
      h(doc, "span", {}, name),
      // The project's settings (the Settings board).
      h(
        doc,
        "button",
        {
          class: "gear",
          test: "settings",
          type: "button",
          on: { click: () => d.boards.show("settings") },
        },
        "⚙",
      ),
    ),
    h(
      doc,
      "div",
      { class: "for-you-entry", test: "for-you", on: { click: () => d.showForYou() } },
      h(doc, "span", {}, "For you"),
      h(doc, "span", {}, String(d.forYou().length)),
    ),
    // The project's web board (Requests, Tickets, the Team) in a window of the app.
    h(
      doc,
      "button",
      { class: "board-entry", test: "board", type: "button", on: { click: () => askBoard(d) } },
      h(doc, "span", {}, "▤ Board"),
      h(doc, "span", { class: "dim" }, "Requests · Tickets"),
    ),
    d.boardNote === undefined
      ? null
      : h(doc, "div", { class: "board-note note", test: "board-note" }, d.boardNote),
    h(
      doc,
      "div",
      { class: "chats", test: "chats" },
      h(doc, "div", { class: "label" }, "GROUPS"),
      ...sb.groups.map((r) => chatRow(d, r)),
      h(doc, "div", { class: "label" }, "DIRECT"),
      ...sb.direct.map((r) => chatRow(d, r)),
    ),
    footer(d),
  );
}

function composerView(d: Desk): HTMLElement | undefined {
  const c = composer(d);
  if (d.pane.pane !== "chat" || c === undefined) return undefined;
  const doc = d.doc;
  const locked = c.locked();
  const note = d.sendNote(d.pane.row.key);
  const send = h(
    doc,
    "button",
    { class: locked ? "send locked" : "send", test: "send", type: "button" },
    locked ? "Keeping…" : "Send",
  );
  send.addEventListener("click", () => sendOpen(d));
  return h(
    doc,
    "div",
    { class: "compose" },
    note === undefined ? null : h(doc, "div", { class: "pink note", test: "send-note" }, note),
    // Reply in thread: what the next message answers.
    replyStrip(d),
    // The draft's files.
    filesView(d),
    h(doc, "div", { class: "field" }, c.el, attachButton(d), send),
  );
}

function main(d: Desk): HTMLElement {
  const doc = d.doc;
  let title: string;
  let body: (HTMLElement | undefined)[];
  const p = d.pane;
  if (p.pane === "for_you") {
    title = "For you";
    body = forYouView(d, () => (d.live.forYouChecked ? nothingForYou(d) : forYouUnread(d)));
  } else if (p.pane === "chat") {
    title = p.row.label;
    const n = d.loadNote(p.row.key);
    const note =
      n === undefined ? undefined : h(doc, "div", { class: "pink", test: "load-note" }, n);
    // One snapshot drawn and followed.
    const shown = d.rows();
    d.follow.before(p.row.key, shown, d.me);
    const rows = shown.map((m) => messageRow(d, m));
    // Loaded and empty (the States board): how to fill it.
    if (rows.length === 0 && note === undefined && d.live.chat(p.row.key) !== undefined)
      rows.push(emptyChat(d, p.row));
    body = [
      note,
      traceCard(d),
      resultsBox(d),
      menuNoteLine(d),
      ...rows,
      ...unsettled(d).map((e) => outboxRow(d, e)),
    ];
  } else if (p.pane === "outbox") {
    title = "Unsent messages";
    body = unsent(d).map((e) => outboxRow(d, e));
  } else {
    [title, body] = d.boards.view(p) ?? ["", []];
  }
  if (p.pane !== "chat") d.follow.left();
  const scroller = h(
    doc,
    "div",
    { class: "pane-body", test: p.pane === "chat" ? "transcript" : "pane-body" },
    ...body.filter((x) => x !== undefined),
  );
  const el = h(
    doc,
    "main",
    { class: "main" },
    // Offline: when it is tried again, and Retry now.
    offlineBanner(d),
    h(doc, "header", { class: "title", test: "title" }, title),
    scroller,
    composerView(d),
  );
  if (p.pane === "chat") queueMicrotask(() => d.follow.drawn(scroller));
  return el;
}

/** Draw the desk. */
export function render(d: Desk): void {
  const doc = d.doc;
  // The focus and the caret stay where they were across the draw.
  const active = doc.activeElement as HTMLInputElement | null;
  const sel =
    active && "selectionStart" in active ? [active.selectionStart, active.selectionEnd] : undefined;
  if (!keyed.has(d)) {
    keyed.add(d);
    // Cmd/Ctrl-K: jump anywhere, wherever the focus is in the window (only for the desk shown).
    doc.addEventListener("keydown", (e) => {
      if (!d.el.isConnected) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        openJump(d);
      }
    });
  }
  // A control drawn anew (a button, a choice) is a new element: the focus goes to its
  // replacement, found by its data-test, so the keyboard keeps its place.
  const was = active !== null && d.el.contains(active) ? active.dataset.test : undefined;
  // In the agent panel: when the window narrows with it closed, its controls are not drawn.
  const inPanel = (active?.closest?.(".agent-panel") ?? null) !== null;
  // A scroll the browser has not said yet is not lost to the draw.
  takeScrolls(d);
  // A focus asked for a control already shown (given back, as after a failed request) is a return:
  // it does not scroll a list away from where it is put back. One drawn by this draw is a move.
  const asked = d.focusNext;
  const returning = asked?.isConnected === true;
  const pane = main(d);
  // The agent panel opened over the transcript (a narrow window): what it covers takes no
  // focus and no click until it is closed.
  pane.inert = d.boards.panelCovers();
  d.el.replaceChildren(rail(d), sidebar(d), pane, d.boards.panel() ?? "", jumpOverlay(d) ?? "");
  // Every list that scrolls was drawn anew: put back where it was (desk-scroll.ts).
  keepScrolls(d);
  const next = d.focusNext;
  d.focusNext = undefined;
  if (next?.isConnected) next.focus({ preventScroll: returning && next === asked });
  // Asked for a control drawn anew since (Jump closed, back to a board's button): its replacement,
  // given the focus back without scrolling a list away from where it was put back.
  else if (next?.dataset.test !== undefined && named(d.el, next.dataset.test) !== null)
    named(d.el, next.dataset.test)?.focus({ preventScroll: true });
  // The focus put back where it was never scrolls a list away from where it was put back.
  else if (active?.isConnected && active !== doc.body) {
    active.focus({ preventScroll: true });
    const [from, to] = sel ?? [null, null];
    if (typeof from === "number")
      active.setSelectionRange?.(from, typeof to === "number" ? to : from);
  } else if (was !== undefined) named(d.el, was)?.focus({ preventScroll: true });
  // What had the focus is now under the open panel (inert): the panel's toggle takes it.
  const now = doc.activeElement;
  if (pane.inert && (now === null || now === doc.body || pane.contains(now)))
    named(d.el, "agent-panel-toggle")?.focus();
  // The window widened while the toggle had the focus: it is not drawn there (it can take no
  // focus), so the panel's first control takes it, unless a focus was asked for.
  else if (next === undefined && !d.boards.narrow() && was === "agent-panel-toggle")
    named(d.el, "Profile")?.focus();
  // The window narrowed with the panel closed while one of its controls had the focus: those are
  // not drawn there, so the strip's toggle takes it.
  else if (next === undefined && inPanel && d.boards.narrow() && (now === null || now === doc.body))
    named(d.el, "agent-panel-toggle")?.focus();
}
