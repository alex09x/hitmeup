/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The overview above a Run's steps (design 1c): the counts row, the timeline
// with one mark per action, the filters with their flat lists and the files
// the agent changed. Built from the same story as the steps.

import {clock, story} from "./run-activity.mjs";
import type {Check, Entry, Row, Story} from "./run-activity.ts";

/** A gap between two neighbouring actions above this gets a caption on the timeline. */
export const PAUSE_MS = 60_000;

export type MarkKind = "command" | "read" | "edit" | "note" | "blocked" | "check";
export type FilterKey = "all" | "notes" | "commands" | "files" | "blocked";

export interface Mark {
  n: number;
  kind: MarkKind;
  at: number;
  /** Milliseconds from the timeline's start. */
  t: number;
  /** "7:28": the time from the timeline's start. */
  time: string;
  /** What the action is, in a line (a hover). */
  text: string;
  /** The step the action is in (to scroll to and open). */
  step: string;
  row?: Row;
  note?: string;
}

export interface Pause { from: number; to: number; name: string; duration: string; caption: string }
export interface Tick { t: number; label: string }
export interface Stat { key: "commands" | "blocked" | "read" | "changed" | "notes" | "failed"; value: number; label: string }
export interface Filter { key: FilterKey; label: string; count: number }
export interface ChangedFile { path: string; place: string; name: string; edits: number }

export interface Overview {
  stats: Stat[];
  /** The head of the list was dropped: the timeline starts at the first kept entry. */
  cut: boolean;
  /** Unix ms of the timeline's 0. */
  origin: number;
  /** Milliseconds from 0 to the end. */
  span: number;
  /** "now" for a live Run, else the end as a clock. */
  endLabel: string;
  live: boolean;
  marks: Mark[];
  pauses: Pause[];
  ticks: Tick[];
  filters: Filter[];
  /** The flat lists of the filters other than All, oldest first. */
  lists: Record<Exclude<FilterKey, "all">, Mark[]>;
  changed: ChangedFile[];
  story: Story;
}

export interface OverviewOptions {
  /** The Run's start in Unix ms; used when the head of the list is intact. */
  start: number;
  /** The Run's end in Unix ms (now, for a live Run). */
  end: number;
  live: boolean;
  /** How many entries at the head of the list were dropped. */
  hidden: number;
}

function markKind(r: Row): MarkKind {
  if (r.blocked) return "blocked";
  if (r.kind === "check") return "check";
  if (r.kind === "edit") return "edit";
  if (r.kind === "read" || r.kind === "search") return "read";
  return "command";
}

/** The word that names a thing that ran: a script's file name, or a command's program. */
function nameOf(m: Mark): string {
  if (m.kind === "note") return "note";
  if (m.row?.kind === "tool") return m.row.title;
  const text = m.row?.kind === "check" ? (m.row.shown ?? m.row.text) : (m.row?.text ?? m.text);
  const words = text.split(/\s+/u).filter((w) => w && !/^[A-Za-z_]\w*=/u.test(w) && w !== "/usr/bin/env");
  // `bash /x/check.sh` is the script; `bun test a.ts` is the program.
  const first = words.find((w) => /\.(sh|py|rb|mjs|js)$/u.test(w)) ?? words[0] ?? text;
  return first.split("/").filter(Boolean).at(-1) ?? first;
}

/** "45 s", "4 min", "1 h 5 min". */
export function durationText(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.round(s / 60);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""}`;
}

const STEPS_S = [10, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 43200, 86400];

function ticksOf(span: number, origin: number): Tick[] {
  const s = span / 1000;
  const every = STEPS_S.find((x) => s / x <= 6) ?? 86400;
  const out: Tick[] = [];
  for (let sec = 0; sec <= s; sec += every) out.push({ t: sec * 1000, label: clock(origin + sec * 1000, origin) });
  return out;
}

function marksOf(s: Story, origin: number): Mark[] {
  const marks: Mark[] = [];
  const add = (m: Omit<Mark, "t" | "time">) => marks.push({ ...m, t: Math.max(0, m.at - origin), time: clock(m.at, origin) });
  for (const st of s.steps) {
    if (st.note) {
      const n = Number(st.key.slice(1));
      add({ n, kind: "note", at: st.at, text: st.note.split("\n")[0] ?? st.note, step: st.key, note: st.note });
    }
    for (const r of st.rows) add({ n: r.n, kind: markKind(r), at: r.at, text: r.title, step: st.key, row: r });
  }
  // A check that has an entry is an action; one without (skipped) did not happen on the list.
  for (const r of s.checks) if (r.n >= 0) add({ n: r.n, kind: "check", at: r.at, text: r.shown ?? r.title, step: "checks", row: r });
  return marks.sort((a, b) => a.at - b.at || a.n - b.n);
}

function pausesOf(marks: Mark[], end: number): Pause[] {
  const out: Pause[] = [];
  marks.forEach((m, i) => {
    const to = marks[i + 1]?.at ?? end;
    if (to - m.at <= PAUSE_MS) return;
    const duration = durationText(to - m.at), name = nameOf(m);
    out.push({ from: m.t, to: m.t + (to - m.at), name, duration, caption: `${name} · ${duration}` });
  });
  return out;
}

function changedOf(marks: Mark[]): ChangedFile[] {
  const files = new Map<string, ChangedFile>();
  for (const m of marks) {
    if (m.row?.kind !== "edit" || m.row.report) continue;
    const path = m.row.place + m.row.text, f = files.get(path);
    if (f) f.edits++;
    else files.set(path, { path, place: m.row.place, name: m.row.text, edits: 1 });
  }
  return [...files.values()];
}

/** The overview of a Run's `entries` (oldest first) and the Runner's `checks`. */
export function overview(entries: Entry[], checks: Check[], o: OverviewOptions): Overview {
  const s = story(entries, checks, o.end);
  const cut = o.hidden > 0;
  const origin = cut ? (entries[0]?.at ?? o.start) : o.start;
  const marks = marksOf(s, origin);
  const span = Math.max(0, o.end - origin);
  const failed = s.counts.failed + s.checks.filter((c) => c.failed).length;
  const c = s.counts;
  const stats: Stat[] = [
    { key: "commands", value: c.commands, label: "commands" },
    { key: "blocked", value: c.blocked, label: "hook refusals" },
    { key: "read", value: c.read, label: "files read" },
    { key: "changed", value: c.changed, label: "files changed" },
    { key: "notes", value: c.notes, label: "agent notes" },
  ];
  if (failed > 0) stats.push({ key: "failed", value: failed, label: failed === 1 ? "failure" : "failures" });
  const lists = {
    notes: marks.filter((m) => m.kind === "note"),
    commands: marks.filter((m) => m.row?.kind === "command"),
    files: marks.filter((m) => m.row && ["read", "edit", "search"].includes(m.row.kind)),
    blocked: marks.filter((m) => m.kind === "blocked"),
  };
  const filters: Filter[] = [
    { key: "all", label: "All", count: marks.length },
    { key: "notes", label: "Notes", count: lists.notes.length },
    { key: "commands", label: "Commands", count: lists.commands.length },
    { key: "files", label: "Files", count: lists.files.length },
    { key: "blocked", label: "Hook refusals", count: lists.blocked.length },
  ];
  return {
    stats, cut, origin, span, live: o.live, endLabel: o.live ? "now" : clock(o.end, origin),
    marks, pauses: pausesOf(marks, o.end), ticks: ticksOf(span, origin), filters, lists,
    changed: changedOf(marks), story: s,
  };
}
