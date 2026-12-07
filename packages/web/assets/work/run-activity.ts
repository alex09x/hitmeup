/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Run's activity as a story (owner, 2026-12-06: the flat list read like
// noodles). The agent's own notes start the steps; the commands, files and
// tool calls between two notes fold under the note before them; the Runner's
// checks end it. A command a harness hook refused is told apart from one
// that failed: it did not run.

export interface Entry { n: number; at: number; kind: string; title: string; state?: string; output?: string }
export interface Check { argv?: string[]; exit?: number | null; secs?: number; skipped?: boolean; tail?: string;
  /** The Runner's list entry number of the check; absent in older facts. */
  entry?: number;
  /** The masked display line of the check; absent in older facts. */
  shown?: string }

export type RowKind = "command" | "read" | "edit" | "search" | "tool" | "check";

export interface Row {
  /** The entry's number; -1 for a check that has no entry. */
  n: number;
  at: number;
  kind: RowKind;
  /** The whole title, as the machine reported it. */
  title: string;
  /** Where it ran or where the file is: a command's `cd` folder, a file's folder. */
  place: string;
  /** What is left: the command without its `cd`, the file's name, the tool. */
  text: string;
  /** Why a hook refused it; empty when none did. */
  blocked: string;
  /** It ran and failed (a refused command did not run). */
  failed: boolean;
  running: boolean;
  /** The end of its output; empty for a refused command. */
  output: string;
  /** A check: whether it passed, and in how many seconds; a skipped one did not run. */
  passed?: boolean;
  secs?: number;
  skipped?: boolean;
  /** A check: the line for its card (the fact's `shown`, else the command text). */
  shown?: string;
  /** A check: its exit code; null or absent when it was stopped. */
  exit?: number | null;
  /** An edit of the agent's own report (runs/<run>/agent/…): not a code change. */
  report?: boolean;
}

export interface Counts {
  commands: number; blocked: number; failed: number; read: number; changed: number;
  searches: number; tools: number; notes: number;
}

export interface Step {
  /** Stable over live updates: the number of the note that starts it. */
  key: string;
  /** The agent's note; empty for the actions before the first note. */
  note: string;
  at: number;
  end: number;
  rows: Row[];
  counts: Counts;
}

export interface Story { settings: string[]; steps: Step[]; checks: Row[]; counts: Counts }

// Claude Code's text for a command its PreToolUse hook refused.
const HOOK = /^PreToolUse:\S+ hook error:\s*/;
// A command that starts by going to a folder: `cd packages/web && …`.
const CD = /^cd\s+([^&;|]*?)\s*&&\s*/;
// The copy of the code a Run works in: its path says nothing to a reader.
const TREE = /^\S*\/runs\/[^/\s]+\/[^/\s]+\/tree(?:\/|$)/;
// A file under the Run's agent folder (not its tree): the agent's report.
// Folders above it may contain spaces; the first /runs/<run>/agent/ decides.
const REPORT = /^(?:(?!\/runs\/[^/]+\/agent\/).)*\/runs\/[^/]+\/agent\/(?!tree(?:\/|$)).+/;
const SETTING = /^(model|effort) set to /;

const zero = (): Counts => ({ commands: 0, blocked: 0, failed: 0, read: 0, changed: 0, searches: 0, tools: 0, notes: 0 });

function count(c: Counts, r: Row): void {
  if (r.kind === "command") c.commands++;
  else if (r.kind === "read") c.read++;
  else if (r.kind === "edit") {
    if (!r.report) c.changed++;
  }
  else if (r.kind === "search") c.searches++;
  else if (r.kind === "tool") c.tools++;
  if (r.blocked) c.blocked++;
  if (r.failed) c.failed++;
}

const OPEN = /^```[\w-]*[ \t]*\n/;
const CLOSE = /(?:^|\n)```[ \t]*$/;
const DROPPED = "… earlier output dropped\n";

/**
 * `output` without the code fence around it: Claude's tool results come as
 * Markdown. An output that does not start with a fence keeps its backticks,
 * unless its start was dropped, and the opening fence with it.
 */
export function unfence(output: string): string {
  if (OPEN.test(output)) return output.replace(OPEN, "").replace(CLOSE, "");
  if (!output.startsWith(DROPPED)) return output;
  const rest = output.slice(DROPPED.length);
  return DROPPED + (OPEN.test(rest) ? rest.replace(OPEN, "") : rest).replace(CLOSE, "");
}

/** Why a hook refused, in one sentence; empty when `output` is not a refusal. */
export function hookReason(output: string | undefined): string {
  const text = output?.startsWith(DROPPED) ? output.slice(DROPPED.length) : output;
  if (!text || !HOOK.test(text)) return "";
  const why = text.replace(HOOK, "").split("\n")[0] ?? "";
  const first = (why.split(/(?<=\.)\s/)[0] ?? why).trim() || "The hook gave no reason.";
  return first.length > 160 ? `${first.slice(0, 159)}…` : first;
}

/** A command split into its `cd` folder (empty for the Run's own copy) and the rest. */
export function splitCommand(title: string): { place: string; text: string } {
  const m = CD.exec(title);
  if (!m) return { place: "", text: title };
  return { place: (m[1] ?? "").replace(TREE, "").trim(), text: title.slice(m[0].length) };
}

/** A path split into its folder (with the last slash) and its name. */
export function splitPath(title: string): { place: string; text: string } {
  const path = title.replace(TREE, "");
  const i = path.lastIndexOf("/");
  return i < 0 ? { place: "", text: path } : { place: path.slice(0, i + 1), text: path.slice(i + 1) };
}

/** A check's command line as one line with no control characters, as the Runner titles its entry. */
const flat = (argv: string[]) => argv.join(" ").split(/\s+/u).filter(Boolean).join(" ").replace(/\p{Cc}/gu, "");

// The Runner's title masks each secret-looking part of a word as "***".
const MASK = "***";
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A title's word `t` for the line's word `l`: the same, or the same around each masked part. */
function sameWord(t: string, l: string): boolean {
  if (t === l) return true;
  if (!t.includes(MASK)) return false;
  return new RegExp(`^${t.split(MASK).map(escape).join(".+")}$`, "su").test(l);
}
// A title is cut at 160 characters, the last one "…" (proto activity.ts).
const TITLE_MAX = 160;

/**
 * Whether entry title `t` can be the Runner's title of check `c`: the same
 * words, a masked part standing for a secret, and the last word of a title
 * cut at its limit a start of the line's word.
 */
function titles(t: string, c: Check): boolean {
  const line = flat(c.argv ?? []);
  if (!line) return false;
  const cut = t.endsWith("…") && [...t].length === TITLE_MAX;
  const tw = (cut ? t.slice(0, -1) : t).split(" "), lw = line.split(" ");
  if (cut ? tw.length > lw.length : tw.length !== lw.length) return false;
  return tw.every((w, i) => {
    const l = lw[i] as string;
    return cut && i === tw.length - 1 ? l.startsWith(w.split("*")[0] as string) : sameWord(w, l);
  });
}

/**
 * The entries of the Runner's checks, by index in `entries`. The Runner runs
 * the checks after the agent ended, in their order, and gives no entry to a
 * skipped one: they are the last command entries. Matched from the end, the
 * agent's own run of the same command stays in its step.
 */
function checkEntries(entries: Entry[], checks: Check[]): Map<number, Check> {
  const found = new Map<number, Check>();
  // A fact with the entry number finds its entry by it, whatever the title says.
  const byN = new Map(entries.map((e, i) => [e.n, i] as const));
  const old: Check[] = [];
  for (const c of checks) {
    if (c.skipped) continue;
    const i = c.entry === undefined ? undefined : byN.get(c.entry);
    if (i !== undefined) found.set(i, c);
    else if (c.entry === undefined) old.push(c);
  }
  // An older fact has no number: by title, from the end.
  for (let i = entries.length - 1, j = old.length - 1; i >= 0 && j >= 0; i--) {
    if (found.has(i)) continue;
    const e = entries[i] as Entry, c = old[j] as Check;
    if (e.kind !== "command" || !titles(e.title, c)) break;
    found.set(i, c);
    j--;
  }
  return found;
}

/** A check with no entry: skipped, or its entry was not kept. */
function factRow(c: Check, end: number): Row {
  const line = flat(c.argv ?? []), passed = !c.skipped && c.exit === 0;
  const row: Row = {
    n: -1, at: end, kind: "check", title: line, place: "", text: line, blocked: "",
    failed: !passed && !c.skipped, running: false, output: c.tail ?? "", passed, shown: c.shown ?? line,
  };
  if (c.exit !== undefined) row.exit = c.exit;
  if (c.skipped) row.skipped = true;
  else if (c.secs !== undefined) row.secs = c.secs;
  return row;
}

/** The entry of a check that has its fact: the fact, not the entry, tells how it ended. */
function checkRow(e: Entry, c: Check, output: string): Row {
  const passed = !c.skipped && c.exit === 0;
  // A check stopped for its time or its output (no exit code) says why only
  // in the fact; a failed one whose entry lost its last lines has them there.
  const tail = c.tail?.trim() ?? "", last = tail.split("\n").at(-1) ?? "";
  const why = !passed && tail && (c.exit === null || !output.includes(last)) ? tail : "";
  const row: Row = {
    n: e.n, at: e.at, kind: "check", title: e.title, ...splitCommand(e.title), blocked: "",
    failed: !passed, running: false, output: [output, why].filter(Boolean).join("\n"), passed,
  };
  row.shown = c.shown ?? row.text;
  if (c.exit !== undefined) row.exit = c.exit;
  if (c.secs !== undefined) row.secs = c.secs;
  return row;
}

function rowOf(e: Entry, check: Check | undefined): Row {
  const output = unfence(e.output ?? "");
  if (check) return checkRow(e, check, output);
  // Only a command that did not run is a refusal: one that ran may print such a text.
  const blocked = e.state === "failed" ? hookReason(output) : "";
  const base = {
    n: e.n, at: e.at, title: e.title, blocked,
    failed: e.state === "failed" && !blocked,
    running: e.state === "running",
    output: blocked ? "" : output,
  };
  if (e.kind === "command") return { ...base, kind: "command", ...splitCommand(e.title) };
  if (e.kind === "edit" && REPORT.test(e.title)) return { ...base, kind: "edit", title: "agent report", place: "", text: "agent report", report: true };
  if (e.kind === "read" || e.kind === "edit") return { ...base, kind: e.kind, ...splitPath(e.title) };
  if (e.kind === "search") return { ...base, kind: "search", place: "", text: e.title };
  return { ...base, kind: "tool", place: "", text: e.title };
}

/** The agent's whole note (the entry's output); older Runs kept only the title. */
const wholeNote = (e: Entry): string => (e.output ?? "").trim() || e.title;

/**
 * The story of `entries` (oldest first). `end` is the Run's end in Unix ms
 * (now, for a live Run); `checks` are the Runner's checks of the candidate,
 * whose entries go to the end.
 */
export function story(entries: Entry[], checks: Check[], end: number): Story {
  const settings: string[] = [];
  const steps: Step[] = [];
  const ran = new Map<Check, Row>();
  const counts = zero();
  const byEntry = checkEntries(entries, checks);
  let cur: Step = { key: "start", note: "", at: entries[0]?.at ?? end, end, rows: [], counts: zero() };
  for (const [i, e] of entries.entries()) {
    if (e.kind === "other" && SETTING.test(e.title)) {
      settings.push(e.title.replace(" set to ", " "));
      continue;
    }
    if (e.kind === "message") {
      counts.notes++;
      if (cur.rows.length || cur.note) steps.push(cur);
      cur = { key: `n${e.n}`, note: wholeNote(e), at: e.at, end, rows: [], counts: zero() };
      continue;
    }
    const check = byEntry.get(i);
    const row = rowOf(e, check);
    if (check) {
      ran.set(check, row);
      continue;
    }
    // The step before the first note starts with its first action.
    if (!cur.note && !cur.rows.length) cur.at = e.at;
    count(counts, row);
    count(cur.counts, row);
    cur.rows.push(row);
  }
  if (cur.rows.length || cur.note) steps.push(cur);
  const first = [...ran.values()][0];
  steps.forEach((s, i) => {
    s.end = steps[i + 1]?.at ?? first?.at ?? end;
  });
  // Every check of the facts, in their order, also one with no entry.
  const done = checks.map((c) => ran.get(c) ?? factRow(c, end));
  return { settings, steps, checks: done, counts };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "5 commands · 1 file read · 2 files changed · 3 tool calls": what a step or a Run did. */
export function countsText(c: Counts): string {
  const parts: string[] = [];
  if (c.commands) parts.push(plural(c.commands, "command", "commands"));
  if (c.read) parts.push(plural(c.read, "file read", "files read"));
  if (c.changed) parts.push(plural(c.changed, "file changed", "files changed"));
  if (c.searches) parts.push(plural(c.searches, "search", "searches"));
  if (c.tools) parts.push(plural(c.tools, "tool call", "tool calls"));
  return parts.join(" · ");
}

/** "0:14", "7:28", "1:02:05": the time from the Run's start. */
export function clock(ms: number, start: number): string {
  const s = Math.max(0, Math.round((ms - start) / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const two = (v: number) => String(v).padStart(2, "0");
  return h ? `${h}:${two(m)}:${two(sec)}` : `${m}:${two(sec)}`;
}
