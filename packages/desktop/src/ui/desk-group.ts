/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An open group's members on the desk (crates/hitmeup-desktop
// src/desk_group.rs, the States board): read when the group is opened (again
// on the refresh while a read failed); the project members not in it can be
// added, one at a time, each answer bound to its generation and said; a
// stopped network side is said.

import type { Member } from "@hitmeup/desktop-core/src/jump.ts";
import type { ChatRow } from "@hitmeup/desktop-core/src/present.ts";
import type { Res } from "../protocol.ts";
import type { Desk } from "./desk.ts";
import { STOPPED } from "./desk-attach.ts";

/** The open group. */
export type GroupState = {
  project: string;
  group: string;
  asked: number;
  pending: boolean;
  /** The members as last read well. */
  members?: unknown;
  /** Why the newest read failed (the members shown may be older). */
  unread?: string;
  /** What became of the last add: the member's name, or why not. */
  added?: Res<string>;
};

/** Chat `row` is opened: a group is read (its members). */
export function watchGroup(d: Desk, row: ChatRow): void {
  if (!row.key[1].startsWith("group:")) {
    d.group = undefined;
    return;
  }
  d.group = {
    project: row.key[0],
    group: row.key[1].slice("group:".length),
    asked: 0,
    pending: false,
  };
  readGroup(d);
}

function readGroup(d: Desk): void {
  const s = d.group;
  if (s === undefined) return;
  const g = d.generation();
  s.asked = g;
  s.pending = true;
  if (!d.ask({ c: "group", project: s.project, group: s.group, generation: g })) {
    s.pending = false;
    s.unread = STOPPED;
  }
}

/** The refresh: an open group whose read failed is read again. */
export function refreshGroup(d: Desk): void {
  const s = d.group;
  if (
    d.pane.pane === "chat" &&
    s !== undefined &&
    !s.pending &&
    s.unread !== undefined &&
    s.unread !== STOPPED
  )
    readGroup(d);
}

/** Add project member `m` to the open group (one at a time). */
export function addToGroup(d: Desk, m: Member): void {
  const s = d.group;
  if (s === undefined || s.pending) return;
  const g = d.generation();
  s.asked = g;
  s.pending = true;
  delete s.added;
  if (
    !d.ask({
      c: "group_add",
      project: s.project,
      group: s.group,
      member: m.id,
      name: m.name,
      generation: g,
    })
  ) {
    s.pending = false;
    s.added = { ok: false, why: STOPPED };
  }
  d.notify();
}

/** A group read (and an add's outcome) came: taken if it is the newest asked of the open group. */
export function onGroup(
  d: Desk,
  project: string,
  group: string,
  generation: number,
  result: Res<unknown>,
  added: Res<string> | undefined,
): void {
  const s = d.group;
  if (s === undefined || s.project !== project || s.group !== group || s.asked !== generation)
    return;
  s.pending = false;
  if (added !== undefined) s.added = added;
  // A failed read keeps the members shown, said not up to date.
  if (result.ok) {
    s.members = result.value;
    delete s.unread;
  } else s.unread = result.why;
}

/** The open group's state, if the open chat is it. */
export function openGroup(d: Desk): GroupState | undefined {
  const s = d.group;
  if (s === undefined || d.pane.pane !== "chat") return undefined;
  const key = d.pane.row.key;
  return key[0] === s.project && key[1] === `group:${s.group}` ? s : undefined;
}

const membersOf = (v: unknown): Record<string, unknown>[] => {
  const m = (v as { members?: unknown } | null)?.members;
  return Array.isArray(m) ? (m as Record<string, unknown>[]) : [];
};

/** The project members not in the open group (once both are read). */
export function groupCandidates(d: Desk): Member[] | undefined {
  const s = openGroup(d);
  if (s?.members === undefined) return undefined;
  const inside = new Set(membersOf(s.members).map((m) => m.id));
  const all = d.members.get(s.project);
  return all?.filter((m) => !inside.has(m.id));
}

export const groupAdded = (d: Desk) => openGroup(d)?.added;

/** Why the open group's newest read failed. */
export const groupUnread = (d: Desk) => openGroup(d)?.unread;

/** Member `name`'s role in the open group, as last read. */
export function groupRole(d: Desk, name: string): string | undefined {
  const r = membersOf(openGroup(d)?.members).find((m) => m.name === name)?.role;
  return typeof r === "string" ? r : undefined;
}

export const groupPending = (d: Desk) => openGroup(d)?.pending === true;
