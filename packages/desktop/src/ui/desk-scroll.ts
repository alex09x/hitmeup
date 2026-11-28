/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The desk is drawn anew on every change, so every list that scrolls is a
// new element each time. A list that still shows the same (the same board
// and subject, the same agent's panel, the same project's chats) is put back
// where the person left it; one that shows something else starts at its
// top. Where it was is taken as the person scrolls it, and read just before
// a draw only from a list laid out and not cut short (one hidden by a narrow
// window, or shorter than it was while it loads or as the window changes,
// reads less than where it was). A list not drawn forgets its place. The
// transcript follows its own rule (desk-follow.ts); Jump's list shows its
// chosen row itself.

import type { Desk } from "./desk.ts";

/** A list's subject and where it was scrolled to. */
type Place = { key: string; top: number };

/** Each desk's lists (by selector): the one subject each shows, and its place. */
const places = new WeakMap<Desk, Map<string, Place>>();

/** The lists that scroll, each with what it shows now: a selector and a key. */
function scrollKeys(d: Desk): [string, string][] {
  const keys: [string, string][] = [
    [".rail", "rail"],
    [".chats", `chats\n${d.project()?.[0] ?? ""}`],
  ];
  const p = d.pane;
  // A board is the same board only for the same subject: a project's settings and section, an
  // agent's profile, the current project's For You.
  const s = d.boards.settings;
  const f = d.boards.profile;
  let subject = "";
  if (p.pane === "settings" && s !== undefined) subject = `\n${s.project}\n${s.section}`;
  else if (p.pane === "profile" && f !== undefined) subject = `\n${f.project}\n${f.agent}`;
  else if (p.pane === "for_you") subject = `\n${d.project()?.[0] ?? ""}`;
  if (p.pane !== "chat") keys.push([".pane-body", `pane\n${p.pane}${subject}`]);
  const a = d.boards.agent;
  if (a !== undefined) keys.push([".agent-panel > .scroll", `agent\n${a.key[0]}\n${a.agent}`]);
  return keys;
}

/**
 * Before `d` is drawn again: a list shown (laid out) whose scroll the
 * browser has not said yet is taken where it is now, unless it is only cut
 * short (shorter than where it was, still loading).
 */
export function takeScrolls(d: Desk): void {
  const kept = places.get(d);
  if (kept === undefined) return;
  for (const [selector, p] of kept) {
    const el = d.el.querySelector<HTMLElement>(selector);
    if (el === null || el.dataset.scroll !== p.key || el.clientHeight === 0) continue;
    const end = el.scrollHeight - el.clientHeight;
    if (el.scrollTop < p.top && el.scrollTop >= end - 1) continue;
    p.top = el.scrollTop;
  }
}

/** The desk `d` was drawn: each list is put back where it was for what it shows, and followed. */
export function keepScrolls(d: Desk): void {
  const kept = places.get(d) ?? new Map<string, Place>();
  places.set(d, kept);
  const keys = scrollKeys(d);
  // A list not drawn now (a chat in the pane, no agent panel): shown again, it starts at its top.
  for (const selector of [...kept.keys()])
    if (!keys.some(([s]) => s === selector)) kept.delete(selector);
  for (const [selector, key] of keys) {
    const el = d.el.querySelector<HTMLElement>(selector);
    // Not drawn after all (the agent panel off its DM): forgotten too.
    if (el === null) {
      kept.delete(selector);
      continue;
    }
    el.dataset.scroll = key;
    let place = kept.get(selector);
    // Another subject: from its top (only the newest subject of a list is kept).
    if (place?.key !== key) {
      place = { key, top: 0 };
      kept.set(selector, place);
    }
    const p = place;
    if (p.top > 0) el.scrollTop = p.top;
    // Put back short of where it was (a list shorter now): that position is not the person's.
    let landed = p.top > 0 && el.scrollTop < p.top ? el.scrollTop : undefined;
    el.addEventListener("scroll", () => {
      const at = el.scrollTop;
      if (landed !== undefined && at === landed) {
        landed = undefined;
        return;
      }
      landed = undefined;
      // At the end of a list now shorter than where it was (the window changed): cut short, not moved.
      if (at < p.top && at >= el.scrollHeight - el.clientHeight - 1) return;
      p.top = at;
    });
  }
}
