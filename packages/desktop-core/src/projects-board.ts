/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Projects board (crates/hitmeup-desktop-core/src/projects_board.rs),
// without a window: one card per project the person belongs to, made from
// what the desk already holds (the chat list: groups, work for you, the
// newest message; the members: people, agents and the person's role), found
// by name and ordered three ways. Favorites are the person's own, kept on
// this device.

import type { Sidebar } from "./present.ts";

/** What a card needs of a member (`GET /v1/projects/{p}/members`). */
export interface Member {
  name: string;
  kind: string;
  role: string | null;
}

/** One project as a card. */
export interface Card {
  id: string;
  name: string;
  /** `you are an owner`, `admin`, `member`; empty until the members come. */
  role: string;
  /** `9 people · 6 agents · 7 groups`. */
  counts: string;
  /** Work for the person in it; `more` past a chat's cap. */
  for_you: number;
  more: boolean;
  /** The newest message: `# ops · the migration …`, or why none. */
  last: string;
  last_at: number | null;
  favorite: boolean;
}

/** How the cards are ordered: favorites first then the newest activity; work for the person first (most first); the newest activity first. */
export type Order = "favorites" | "for_you" | "all";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What the newest message line says. */
function lastLine(
  newest: { label: string; last: string | null } | undefined,
  loaded: boolean,
): string {
  if (newest !== undefined) return `${newest.label} · ${newest.last ?? ""}`;
  return loaded ? "Nothing written yet" : "Loading…";
}

/** The cards of `projects` (id, name), seen by `me`. */
export function cards(
  projects: readonly [string, string][],
  sidebars: ReadonlyMap<string, Sidebar>,
  members: ReadonlyMap<string, readonly Member[]>,
  me: string,
  favorites: ReadonlySet<string>,
): Card[] {
  return projects.map(([id, name]) => {
    const sb = sidebars.get(id);
    const rows = sb === undefined ? [] : [...sb.groups, ...sb.direct];
    const ms = members.get(id);
    const r = ms?.find((m) => m.name === me && m.kind === "human")?.role ?? null;
    const role = r === "owner" ? "you are an owner" : (r ?? "");
    const count = (k: string) => ms?.filter((m) => m.kind === k).length ?? 0;
    const counts: string[] = [];
    if (ms !== undefined) {
      counts.push(
        plural(count("human"), "person", "people"),
        plural(count("agent"), "agent", "agents"),
      );
    }
    if (sb !== undefined) counts.push(plural(sb.groups.length, "group", "groups"));
    // The newest: the last of equals, as Rust's `max_by_key` takes it.
    let newest: (typeof rows)[number] | undefined;
    for (const row of rows) {
      if (row.last_at === null) continue;
      if (newest === undefined || (newest.last_at as number) <= row.last_at) newest = row;
    }
    return {
      id,
      name,
      role,
      counts: counts.join(" · "),
      for_you: rows.reduce((n, x) => n + x.for_you, 0),
      more: rows.some((x) => x.more),
      last: lastLine(newest, sb !== undefined),
      last_at: newest?.last_at ?? null,
      favorite: favorites.has(id),
    };
  });
}

/**
 * `text` case-folded, character by character: lower, upper and lower again,
 * which gives Unicode's full folds for what the Rust desktop folds with ICU
 * data (final sigma, ß, ligatures). Per character: a whole word would take
 * the final-sigma rule of JS case mapping.
 */
const folded = (t: string) =>
  [...t].map((c) => c.toLowerCase().toUpperCase().toLowerCase()).join("");

/** Whether `name` has `query` in it, case aside. */
function found(name: string, query: string): boolean {
  const q = folded(query.trim());
  return q === "" || folded(name).includes(q);
}

/** The cards shown: those found by `query`, in `order` (ties by name). */
export function board(all: readonly Card[], query: string, order: Order): Card[] {
  const newest = (c: Card) => c.last_at ?? Number.NEGATIVE_INFINITY;
  const byName = (a: Card, b: Card) => Number(a.name > b.name) - Number(a.name < b.name);
  const byNewest = (a: Card, b: Card) => {
    const d = newest(b) - newest(a);
    return Number.isNaN(d) ? 0 : d;
  };
  const cmp = (a: Card, b: Card): number => {
    if (order === "favorites" && a.favorite !== b.favorite) return a.favorite ? -1 : 1;
    if (order === "for_you" && a.for_you !== b.for_you) return b.for_you - a.for_you;
    return byNewest(a, b) || byName(a, b);
  };
  return all.filter((c) => found(c.name, query)).sort(cmp);
}
