/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// "Jump anywhere" on the desk (crates/hitmeup-desktop src/desk_jump.rs, the
// CommandK board): Cmd/Ctrl-K opens it over the desk with the focus in its
// field; ↑↓ choose (the chosen line scrolled into view), Enter or a click
// opens, Esc or a click outside closes and the focus goes back where it was. A
// changed query chooses its first line again, and a choice is always one of
// the lines shown. A person opens their DM (desk-newdm.ts).

import {
  type ChatHit,
  type Found,
  jump,
  type MessageHit,
  type PersonHit,
} from "@hitmeup/desktop-core/src/jump.ts";
import { Composer } from "../composer.ts";
import { type Desk, sameKey } from "./desk.ts";
import { open, openPerson } from "./desk-newdm.ts";

/** "Jump anywhere" while open. */
export type JumpState = {
  input: Composer;
  selected: number;
  /** The query `selected` was chosen for: another query starts at its first line. */
  selectedFor: string;
  /** Where the focus goes back on Esc. */
  back: Element | null;
};

/** One line that can be opened, in the order shown. */
export type Pick =
  | { pick: "person"; hit: PersonHit }
  | { pick: "chat"; hit: ChatHit }
  | { pick: "message"; hit: MessageHit };

/** The chosen line among `n` lines: always one of them (0 when none). */
function chosen(d: Desk, n: number): number {
  const j = d.jump;
  if (j === undefined || j.input.text() !== j.selectedFor) return 0;
  return Math.min(j.selected, Math.max(n - 1, 0));
}

/** Whether "jump anywhere" is open, and its chosen line. */
export const jumpSelected = (d: Desk) =>
  d.jump === undefined ? undefined : chosen(d, picks(d).length);

/** What the query finds now. */
export function found(d: Desk): Found {
  if (d.jump === undefined) return { people: [], chats: [], messages: [] };
  return jump(d.jump.input.text(), {
    projects: d.projects,
    sidebars: d.sidebars,
    members: d.members,
    me: d.me,
    loaded: d.live.loaded(),
    offsetMin: d.offsetMin,
  });
}

/** The lines that can be opened, in order. */
export function picks(d: Desk): Pick[] {
  const f = found(d);
  return [
    ...f.people.map((hit): Pick => ({ pick: "person", hit })),
    ...f.chats.map((hit): Pick => ({ pick: "chat", hit })),
    ...f.messages.map((hit): Pick => ({ pick: "message", hit })),
  ];
}

/** Open "jump anywhere" (again: its field takes the focus). */
export function openJump(d: Desk): void {
  if (d.jump === undefined) {
    const input = new Composer(d.doc, "Jump to a chat, a person, an agent or a message");
    input.onSubmit = () => pick(d, chosen(d, picks(d).length));
    input.el.addEventListener("input", () => d.notify());
    input.el.addEventListener("keydown", (e) => {
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        moveJump(d, e.key === "ArrowUp" ? -1 : 1);
      } else if (e.key === "Escape") {
        e.preventDefault();
        closeJump(d);
      }
    });
    d.jump = { input, selected: 0, selectedFor: "", back: d.doc.activeElement };
  }
  d.focusNext = d.jump.input.el;
  d.notify();
}

/** Close it; the focus goes back where it was. */
export function closeJump(d: Desk): void {
  const back = d.jump?.back;
  d.jump = undefined;
  if (back instanceof d.doc.defaultView!.HTMLElement) d.focusNext = back;
  d.notify();
}

/** Choose the line `by` lines down (up when negative), within the list. */
export function moveJump(d: Desk, by: number): void {
  const n = picks(d).length;
  const next = Math.min(Math.max(chosen(d, n) + by, 0), Math.max(n - 1, 0));
  if (d.jump !== undefined) {
    d.jump.selected = next;
    d.jump.selectedFor = d.jump.input.text();
  }
  d.notify();
}

/** Open line `i` (the jump closes; the opened chat takes the focus). */
export function pick(d: Desk, i: number): void {
  const p = picks(d)[i];
  if (p === undefined) return;
  d.jump = undefined;
  if (p.pick === "chat") {
    d.current = p.hit.row.key[0];
    open(d, p.hit.row);
  } else if (p.pick === "person") openPerson(d, p.hit.member);
  else {
    const key = p.hit.key;
    const sb = d.sidebars.get(key[0]);
    const row = sb && [...sb.groups, ...sb.direct].find((r) => sameKey(r.key, key));
    if (row !== undefined) {
      d.current = key[0];
      open(d, row);
    }
  }
  d.notify();
}
