/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Projects board on the desk (crates/hitmeup-desktop src/
// desk_projects.rs): every project as a card (or a dense line), found by
// name, ordered by favorites, work for you or activity; a card opens its
// project; a star keeps it among the favorites (kept on this device by the
// network process; a failure is said, the star stays for this run). New
// project and Join with an invite ask the server, and the answer opens the
// project once it is listed, or says why not. While a form is asked it is
// locked: its text and its kind stay what was asked. One project creation
// keeps one idempotency key while its name is unchanged, so a retry after a
// lost answer makes it once. The cards are made in desktop-core
// projects-board.ts.

import { board, type Card, cards, type Order } from "@hitmeup/desktop-core/src/projects-board.ts";
import type { Cmd, Res } from "../protocol.ts";
import type { Desk } from "./desk.ts";
import { STOPPED } from "./desk-you.ts";
import { h } from "./dom.ts";

export type Form = "new_project" | "join";

/** An open form: its kind, its field, and a number naming this form (a later form is another). */
export type OpenForm = { kind: Form; input: HTMLInputElement; id: number };

export class ProjectsState {
  /** The search field (made with the first drawing, kept across drawings). */
  query: HTMLInputElement | undefined;
  order: Order = "favorites";
  dense = false;
  form: OpenForm | undefined;
  /** What was asked and not answered yet. */
  asking = false;
  /** The last creation asked: (name, idempotency key). */
  attempt: [string, string] | undefined;
  /** The project made or joined (its id from the server's answer), opened once it is listed. */
  joined: string | undefined;
  /**
   * An answer was lost: the SAME request (same form, same text, same key) is
   * asked again when the projects are found again; the server's replay
   * decides it, never a name in the list. Bound to the form: a later form
   * never gets it.
   */
  reconcile: [number, string] | undefined;
  /** The request asked again on its own already (once only). */
  autoAsked: [number, string] | undefined;
  /** Why the last form or favorite failed. */
  note: string | undefined;
  seq = 0;
  /** Stars asked and not answered yet. */
  starring = 0;
  /** Stars the network process could not keep: as chosen for this run (on or off). */
  readonly unkept = new Map<string, boolean>();
  /** Each project's newest star asked (its number). */
  readonly lastStar = new Map<string, number>();
  /** The form's field had the focus when it was asked: it takes it back if the answer is a failure. */
  focusOnFail = false;
  /** Stops watching for a click of the person's while a form is asked. */
  stopWatchingClicks: (() => void) | undefined;
}

const state = (d: Desk) => d.boards.projects;

/** The search field, made once. */
export function queryInput(d: Desk): HTMLInputElement {
  const s = state(d);
  s.query ??= h(d.doc, "input", {
    class: "field",
    test: "project-query",
    placeholder: "Find a project",
    on: { input: () => d.notify() },
  });
  return s.query;
}

/** Show the board, its search focused. */
export function showProjects(d: Desk): void {
  d.pane = { pane: "projects" };
  d.focusNext = queryInput(d);
  d.notify();
}

/** The cards shown now (projects whose chat list is not checked since the projects were found again show nothing of their chats). */
export function projectCards(d: Desk): Card[] {
  const checked = new Map([...d.sidebars].filter(([p]) => !d.unchecked.has(p)));
  const members = new Map(
    [...d.members].map(([p, ms]) => [
      p,
      ms.map((m) => ({ name: m.name, kind: m.kind, role: m.role ?? null })),
    ]),
  );
  const all = cards(d.projects, checked, members, d.me, d.boards.favorites);
  return board(all, state(d).query?.value ?? "", state(d).order);
}

export function setOrder(d: Desk, order: Order): void {
  state(d).order = order;
  d.notify();
}

export function setDense(d: Desk, dense: boolean): void {
  state(d).dense = dense;
  d.notify();
}

/** Star or unstar project `id`: changed in the favorites file by the network process; a failure is said, the star stays for this run. */
export async function toggleFavorite(d: Desk, id: string): Promise<void> {
  const s = state(d);
  const on = !d.boards.favorites.has(id);
  // Shown at once, so a second click before the answer toggles back (never the same star twice).
  if (on) d.boards.favorites.add(id);
  else d.boards.favorites.delete(id);
  s.note = undefined;
  s.starring += 1;
  // This project's newest star asked: only its answer decides what is kept of the project.
  s.seq += 1;
  const mine = s.seq;
  s.lastStar.set(id, mine);
  d.notify();
  let r: Res<string[]>;
  try {
    r = await d.starter.star(id, on);
  } catch (e) {
    r = { ok: false, why: e instanceof Error ? e.message : String(e) };
  }
  s.starring -= 1;
  // The file changes in the order asked: the last answer kept lists what it holds.
  if (r.ok) {
    d.boards.kept.favorites = [...r.value];
    d.boards.kept.changed?.(d);
  }
  const newest = s.lastStar.get(id) === mine;
  // Said only for the project's newest star: a later one kept supersedes an earlier failure.
  if (newest && !r.ok) s.note = `Favorites are not kept: ${r.why}`;
  if (newest && r.ok) s.unkept.delete(id);
  // Not kept: the star stays as chosen for this run, whatever a later answer about another project lists.
  else if (newest) s.unkept.set(id, on);
  showKeptStars(d);
  d.notify();
}

/**
 * With no star of `d` on its way, what it shows is what the favorites file
 * holds (kept by any desk of the window, a late one too), with its own stars
 * not kept over it; an earlier answer is never shown over a later click.
 * Whether it changed what is shown.
 */
export function showKeptStars(d: Desk): boolean {
  const s = d.boards.projects;
  if (s.starring !== 0) return false;
  const all = new Set(d.boards.kept.favorites);
  for (const [p, starred] of s.unkept) {
    if (starred) all.add(p);
    else all.delete(p);
  }
  d.boards.favorites = all;
  return true;
}

/** Open form `f` (or close it when it is open); never while a form is asked. */
export function openForm(d: Desk, f: Form): void {
  const s = state(d);
  if (s.asking) {
    s.note = "Waiting for the server's answer first.";
    d.notify();
    return;
  }
  if (s.form?.kind === f) {
    s.form = undefined;
    d.notify();
    return;
  }
  const hint =
    f === "new_project" ? "name: letters, digits, - and _" : "the invite link you were given";
  const input = h(d.doc, "input", { class: "field", test: "form-input", placeholder: hint });
  input.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter") submitForm(d, input.value);
  });
  s.seq += 1;
  s.form = { kind: f, input, id: s.seq };
  s.note = undefined;
  d.focusNext = input;
  d.notify();
}

function lock(s: ProjectsState, locked: boolean): void {
  s.asking = locked;
  if (s.form !== undefined) s.form.input.disabled = locked;
}

/** The open form's text was submitted: ask the server (once at a time; a creation of the same name keeps its key). */
export function submitForm(d: Desk, given: string): void {
  const s = state(d);
  const f = s.form;
  const text = given.trim();
  if (f === undefined || text === "" || s.asking) return;
  let ask: Cmd;
  if (f.kind === "new_project") {
    let key = s.attempt !== undefined && s.attempt[0] === text ? s.attempt[1] : undefined;
    if (key === undefined) {
      s.seq += 1;
      key = `new-project-${d.shell.now()}-${s.seq}`;
    }
    s.attempt = [text, key];
    ask = { c: "new_project", name: text, key };
  } else ask = { c: "join_invite", invite: text };
  s.note = undefined;
  // This request is itself the check of any lost answer.
  s.reconcile = undefined;
  const hadFocus = d.doc.activeElement === f.input;
  // Kept for the answer: the field takes the focus back on a failure only if it had it.
  s.focusOnFail = hadFocus;
  // Locking the field drops its focus to the page by itself: only a click of the person's
  // meanwhile means they moved elsewhere.
  s.stopWatchingClicks?.();
  if (hadFocus) {
    const moved = () => {
      s.focusOnFail = false;
    };
    d.doc.addEventListener("pointerdown", moved, { capture: true, once: true });
    s.stopWatchingClicks = () => d.doc.removeEventListener("pointerdown", moved, { capture: true });
  }
  lock(s, true);
  if (!d.ask(ask)) {
    // Nothing will answer: say so, keep the text; the field gets back the focus it had (only if it had it).
    lock(s, false);
    s.note = STOPPED;
    if (hadFocus) d.focusNext = f.input;
    // No answer will come: nothing to watch for.
    s.stopWatchingClicks?.();
    s.stopWatchingClicks = undefined;
    s.focusOnFail = false;
  }
  d.notify();
}

const sameAs = (a: [number, string] | undefined, b: [number, string] | undefined) =>
  a !== undefined && b !== undefined && a[0] === b[0] && a[1] === b[1];

/**
 * The server answered the form: the project opens once listed, or the form
 * says why not (and keeps its text). With no answer at all the projects are
 * found again, and then the same request is asked again: its replay is the
 * answer.
 */
export function onJoined(d: Desk, r: Res<[string, string]>, uncertain: boolean): void {
  const s = state(d);
  lock(s, false);
  // Not done: the field that had the focus when asked (locked, it lost it to the page) takes it
  // again so Enter asks again, unless the person clicked or tabbed elsewhere since.
  const active = d.doc.activeElement;
  if (
    !r.ok &&
    s.focusOnFail &&
    s.form !== undefined &&
    d.pane.pane === "projects" &&
    (active === null || active === d.doc.body || active === s.form.input || !active.isConnected)
  )
    d.focusNext = s.form.input;
  s.focusOnFail = false;
  s.stopWatchingClicks?.();
  s.stopWatchingClicks = undefined;
  if (r.ok) {
    s.form = undefined;
    s.attempt = undefined;
    s.autoAsked = undefined;
    s.joined = r.value[0];
    openJoined(d);
    return;
  }
  if (!uncertain) {
    s.attempt = undefined;
    s.reconcile = undefined;
    s.autoAsked = undefined;
    s.note = r.why;
    return;
  }
  const self: [number, string] | undefined =
    s.form === undefined ? undefined : [s.form.id, s.form.input.value.trim()];
  if (sameAs(self, s.autoAsked)) {
    s.note = `Still no answer (${r.why}); it may be done. Press Enter to ask the same again: it is made once at most.`;
  } else {
    s.reconcile = self;
    s.note = `No answer came (${r.why}); it may be done. Asking again once the projects are found again.`;
  }
}

/**
 * The projects were found again: a request whose answer was lost is asked
 * again, the same (same key), if its form is still the one open with the
 * same text and nothing else is asked; else it is dropped.
 */
export function reconcileBoard(d: Desk): void {
  const s = state(d);
  const asked = s.reconcile;
  s.reconcile = undefined;
  if (asked === undefined || s.form === undefined || s.asking) return;
  if (!sameAs([s.form.id, s.form.input.value.trim()], asked)) return;
  // Once only: a further lost answer is left to the person (Enter asks the same, safely).
  s.autoAsked = asked;
  submitForm(d, asked[1]);
}

/** The project made or joined (by the id the server answered) is listed now: open it. */
export function openJoined(d: Desk): void {
  const s = state(d);
  const id = s.joined;
  if (id === undefined || !d.projects.some(([p]) => p === id)) return;
  s.joined = undefined;
  d.current = id;
  d.pane = { pane: "for_you" };
}
