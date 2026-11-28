/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// "Jump anywhere" (crates/hitmeup-desktop-core src/jump.rs, the CommandK
// board), without a window: what a query finds among the people and agents of
// the caller's projects, their chats, and the messages this app has loaded
// (never the server's whole history), each with the part that matched. `#`
// looks only at chats, `@` only at people and agents, `>` only at commands. A
// match ignores case; a name that starts with the query comes first, then a
// word that does, then the query anywhere inside. Offsets are string offsets
// (UTF-16 units) on character boundaries.

import { oneLine } from "@hitmeup/proto";
import type { ChatKey } from "./live.ts";
import { at, rfc3339Ms, s } from "./live-rows.ts";
import { type ChatRow, clock, type Sidebar } from "./present.ts";

/** How many of each kind are shown. */
export const PEOPLE = 8;
export const CHATS = 8;
export const MESSAGES = 10;

/** A half-open range of string offsets. */
export type Range = { start: number; end: number };

/** A member of a project (`GET /v1/projects/{p}/members`). */
export type Member = {
  project: string;
  id: string;
  name: string;
  /** `human`, `agent`, `service`. */
  kind: string;
  roles: string[];
  /** A person's place in the project: `owner`, `admin`, `member`. */
  role?: string;
};

/** The members of `project` in a members page. */
export function membersFromList(project: string, page: unknown): Member[] {
  const items = at(page, "items");
  return (Array.isArray(items) ? items : [])
    .map((m): Member => {
      const roles = at(m, "roles");
      const role = at(m, "role");
      const out: Member = {
        project,
        id: s(at(m, "id")),
        name: s(at(m, "name")),
        kind: s(at(m, "kind")),
        roles: (Array.isArray(roles) ? roles : []).filter(
          (r): r is string => typeof r === "string",
        ),
      };
      if (typeof role === "string") out.role = role;
      return out;
    })
    .filter((m) => m.name !== "");
}

/** What a query looks at. */
export type Mode = "all" | "chats" | "people" | "commands";

/** The mode a query asks for, and the query without its sign. */
export function mode(query: string): [Mode, string] {
  const q = query.trimStart();
  if (q.startsWith("#")) return ["chats", q.slice(1)];
  if (q.startsWith("@")) return ["people", q.slice(1)];
  if (q.startsWith(">")) return ["commands", q.slice(1)];
  return ["all", q];
}

/**
 * `c` with Unicode's full default case folding, as near as the platform has
 * it: upper then lower case maps ß to ss, final sigma to σ, ligatures (ﬁ → fi),
 * Greek with iota subscript (ᾀ → ἀι) and Armenian ligatures (և → եւ).
 */
const fold = (c: string): string[] => [...c.toUpperCase().toLowerCase()];

/** Whether `c` is a letter or a digit. */
const alnum = (c: string) => /[\p{L}\p{N}]/u.test(c);

/**
 * Where `q` is in `text`, case-folded: (rank, range in `text`, on its
 * character boundaries). Rank 0: `text` starts with it; 1: a word does; 2:
 * anywhere.
 */
export function find(text: string, query: string): [number, Range] | undefined {
  const q = [...query.trim()].flatMap(fold);
  if (q.length === 0) return undefined;
  const chars: [number, string][] = [];
  let off = 0;
  for (const c of text) {
    chars.push([off, c]);
    off += c.length;
  }
  let best: [number, Range] | undefined;
  for (let start = 0; start < chars.length; start++) {
    let k = 0;
    let end = start;
    while (k < q.length && end < chars.length) {
      const low = fold((chars[end] as [number, string])[1]);
      if (!low.every((c, i) => q[k + i] === c)) break;
      k += low.length;
      end += 1;
    }
    if (k < q.length) continue;
    let rank = 2;
    if (start === 0) rank = 0;
    else if (!alnum((chars[start - 1] as [number, string])[1])) rank = 1;
    const range = {
      start: (chars[start] as [number, string])[0],
      end: chars[end]?.[0] ?? text.length,
    };
    if (best === undefined || rank < best[0]) best = [rank, range];
    if (rank === 0) break;
  }
  return best;
}

/** A person or an agent found. */
export type PersonHit = {
  member: Member /** Where: `shop > @shop/builder · %developer`. */;
  line: string;
  mark: Range;
};

/** A chat found (in the current project's list or another's). */
export type ChatHit = { row: ChatRow /** Its project's name. */; project: string; mark: Range };

/** A loaded message found. */
export type MessageHit = {
  key: ChatKey;
  id: string;
  /** Its one safe line, `mark` in it. */
  text: string;
  mark: Range;
  /** Where: `shop > #ops · builder · 09:43`. */
  line: string;
};

/** What a query found, each kind best first. */
export type Found = { people: PersonHit[]; chats: ChatHit[]; messages: MessageHit[] };

/** What jumping can look at. */
export type Sources = {
  /** (id, name) of each project. */
  projects: readonly (readonly [string, string])[];
  sidebars: ReadonlyMap<string, Sidebar>;
  members: ReadonlyMap<string, Member[]>;
  /** Who is looking (not found). */
  me: string;
  /** The loaded chats, each in `seq` order. */
  loaded: readonly (readonly [ChatKey, readonly unknown[]])[];
  offsetMin: number;
};

/** At most this many characters of a message are shown, this many before its match. */
const EXCERPT = 120;
const BEFORE = 30;

/** An excerpt of one safe `line` around range `mark` (`…` where it was cut), and the mark in it. */
export function excerpt(line: string, mark: Range): [string, Range] {
  const starts: number[] = [];
  let off = 0;
  for (const c of line) {
    starts.push(off);
    off += c.length;
  }
  if (starts.length <= EXCERPT) return [line, mark];
  const atIdx = starts.findIndex((i) => i >= mark.start);
  const first = atIdx < 0 ? starts.length : atIdx;
  const to = Math.min(Math.max(first - BEFORE, 0) + EXCERPT, starts.length);
  const from = to - EXCERPT;
  const a = starts[from] as number;
  const b = starts[to] ?? line.length;
  const lead = from > 0 ? "…" : "";
  const tail = b < line.length ? "…" : "";
  const shift = (i: number) => Math.min(Math.max(i, a), b) - a + lead.length;
  return [`${lead}${line.slice(a, b)}${tail}`, { start: shift(mark.start), end: shift(mark.end) }];
}

function bestFirst<T>(v: [number, T][], n: number): T[] {
  return v
    .map((x, i) => [x, i] as const)
    .sort((x, y) => x[0][0] - y[0][0] || x[1] - y[1])
    .slice(0, n)
    .map(([x]) => x[1]);
}

/** Strings in code-unit order, as Rust compares them. */
function cmp(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** What `query` finds in `src`. */
export function jump(query: string, src: Sources): Found {
  const [m, q] = mode(query);
  const nameOf = (p: string) => src.projects.find(([id]) => id === p)?.[1] ?? p;
  const out: Found = { people: [], chats: [], messages: [] };
  if (m === "all" || m === "people") {
    const hits: [number, PersonHit][] = [];
    for (const [p] of src.projects)
      for (const mem of src.members.get(p) ?? []) {
        if (mem.name === src.me) continue;
        const f = find(mem.name, q);
        if (f === undefined) continue;
        const project = nameOf(p);
        const line = `${project} > @${project}/${mem.name}${mem.roles.map((r) => ` · %${r}`).join("")}`;
        hits.push([f[0], { member: mem, line, mark: f[1] }]);
      }
    out.people = bestFirst(hits, PEOPLE);
  }
  if (m === "all" || m === "chats") {
    const hits: [number, ChatHit][] = [];
    for (const [p, project] of src.projects) {
      const sb = src.sidebars.get(p);
      if (sb === undefined) continue;
      for (const row of [...sb.groups, ...sb.direct]) {
        const label = row.label.replace(/^(?:# )+/, "");
        const f = find(label, q);
        if (f === undefined) continue;
        // The mark in the label as shown.
        const shift = row.label.length - label.length;
        hits.push([
          f[0],
          { row, project, mark: { start: f[1].start + shift, end: f[1].end + shift } },
        ]);
      }
    }
    out.chats = bestFirst(hits, CHATS);
  }
  if (m === "all") {
    const hits: [number, MessageHit][] = [];
    for (const [key, msgs] of src.loaded) {
      const sb = src.sidebars.get(key[0]);
      const chat =
        sb &&
        [...sb.groups, ...sb.direct].find((r) => r.key[0] === key[0] && r.key[1] === key[1])?.label;
      for (const msg of [...msgs].reverse()) {
        const deleted = at(msg, "deleted");
        if (deleted !== null && deleted !== undefined) continue;
        // The whole text is searched, then cut around the match.
        const whole = oneLine(s(at(msg, "body")));
        const f = find(whole, q);
        if (f === undefined) continue;
        const [text, mark] = excerpt(whole, f[1]);
        const from = at(at(msg, "from"), "name");
        const created = s(at(msg, "created_at"));
        const line = `${nameOf(key[0])} > ${chat ?? "a chat"} · ${typeof from === "string" ? from : "someone"} · ${clock(created, src.offsetMin)}`;
        hits.push([rfc3339Ms(created), { key, id: s(at(msg, "id")), text, mark, line }]);
      }
    }
    // Newest first by time (not by the text of the time), then a fixed order.
    hits.sort(
      (a, b) =>
        b[0] - a[0] ||
        cmp(a[1].key[0], b[1].key[0]) ||
        cmp(a[1].key[1], b[1].key[1]) ||
        cmp(a[1].id, b[1].id),
    );
    out.messages = hits.slice(0, MESSAGES).map((h) => h[1]);
  }
  return out;
}
