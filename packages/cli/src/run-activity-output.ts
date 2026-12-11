/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a tool call printed, kept bounded while it runs: the beginning and the
// end of each of its streams. A command that runs or ended well shows the end
// of its output, as ever (`activity.output`). A call that failed shows the
// beginning too: a diagnostic usually starts with what went wrong, and the
// failure may be reported after the output, in an event that does not repeat it.

import { activity } from "@hitmeup/proto";

/** The raw characters a stream keeps from its beginning, and from its end. */
const HEAD = activity.OUTPUT_MAX;
const TAIL = 2 * activity.OUTPUT_MAX;
/** The line that stands for what a failed call's excerpt leaves out. */
export const MORE = "… more output dropped";
/** The characters a failed call's excerpt takes; the rest of OUTPUT_MAX is room for a mask that lengthens a line. */
const FAILED_MAX = activity.OUTPUT_MAX - 100;
/** The share of a cut stream's excerpt that its beginning gets. */
const FIRST = 0.6;

/** One stream so far: its first HEAD characters, and of what followed the last TAIL (`cut`: some went). */
export interface Printed {
  head: string;
  tail: string;
  cut: boolean;
}

/** What one event tells of a tool call's output. */
export interface Heard {
  /** Its streams, each whole so far: they replace what was kept. */
  whole?: string[];
  /** More of its terminal's output: it follows what the terminal gave before. */
  more?: string;
  /** Its exit code. */
  code?: number;
}

/** What a tool call has printed so far (`stream`: as its terminal's output), and its exit code. */
export interface Said {
  parts: Printed[];
  stream: boolean;
  code?: number;
}

/** `p` with `text` after it. */
export function more(p: Printed, text: string): Printed {
  const room = p.tail === "" && !p.cut ? HEAD - p.head.length : 0;
  const tail = p.tail + text.slice(room);
  const cut = p.cut || tail.length > TAIL;
  return { head: p.head + text.slice(0, room), tail: tail.slice(-TAIL), cut };
}

export const printed = (text = ""): Printed => more({ head: "", tail: "", cut: false }, text);

/**
 * `was` after an event. Whole texts replace what was kept, for a call that
 * keeps them (`texts`: a command, or a call that has failed). A terminal's
 * output follows what it gave before, while the call is `open`: an event
 * repeated after the call's end adds nothing.
 */
export function heard(
  was: Said | undefined,
  h: Heard,
  texts: boolean,
  open: boolean,
): Said | undefined {
  const whole = (h.whole ?? []).filter((t) => t !== "");
  let now = was;
  if (h.more !== undefined && h.more !== "" && open) {
    const before = was?.stream === true ? was.parts[0] : undefined;
    now = { ...was, parts: [more(before ?? printed(), h.more)], stream: true };
  } else if (whole.length > 0 && texts) {
    now = { ...was, parts: whole.map((t) => printed(t)), stream: false };
  }
  if (h.code !== undefined && now?.code !== h.code) {
    now = { parts: [], stream: false, ...now, code: h.code };
  }
  return now;
}

const size = (lines: string[]) => lines.reduce((n, l) => n + l.length + 1, 0);

/** The end of a cut stream: its whole lines (a line cut at its start goes, unless it is the only one). */
function lastLines(p: Printed): string {
  const t = p.tail.replace(/\n+$/, "");
  const nl = t.indexOf("\n");
  return nl < 0 ? t.replace(/^[\uDC00-\uDFFF]/, "") : t.slice(nl + 1);
}

/** The end of the streams as a running or finished command shows it: `activity.output` of all it printed. */
export function endOf(parts: Printed[]): string {
  const whole = (p: Printed) => p.head + p.tail;
  const last = parts.findLastIndex((p) => p.cut);
  if (last < 0) return activity.output(parts.map(whole).join("\n"));
  const rest = parts.slice(last + 1).map(whole);
  return activity.output([activity.DROPPED, lastLines(parts[last] as Printed), ...rest].join("\n"));
}

/** A stream's lines as an entry keeps them; `gap`: the index of the first line after what the stream lost, or -1. */
interface Lines {
  lines: string[];
  gap: number;
}

function linesOf(p: Printed): Lines {
  if (!p.cut) {
    const all = (p.head + p.tail).replace(/\n+$/, "").split("\n");
    return { lines: all.map(activity.outputLine), gap: -1 };
  }
  // Only whole lines on both sides of the gap, and of a lone cut line only
  // whole words, so no secret is shown cut in two and unmasked.
  const words = (l: string, cutEnd: RegExp) => (/\s/.test(l) ? l.replace(cutEnd, "") : l);
  const first = p.head.replace(/[\uD800-\uDBFF]$/, "").split("\n");
  if (first.length > 1) first.pop();
  else first[0] = words(first[0] ?? "", /\S+$/);
  const last = lastLines(p).split("\n");
  if (last.length === 1) last[0] = words(last[0] ?? "", /^\S+/);
  return { lines: [...first, ...last].map(activity.outputLine), gap: first.length };
}

/** `budget` characters of a stream: all of it, or its first lines, MORE, and its last lines. */
function excerpt({ lines, gap }: Lines, budget: number): string[] {
  if (gap < 0 && size(lines) <= budget) return lines;
  const room = Math.max(budget - MORE.length - 1, 0);
  const first = Math.floor(room * FIRST);
  const stop = gap < 0 ? lines.length : gap;
  let i = 0;
  let used = 0;
  while (i < stop && used + (lines[i] as string).length + 1 <= first) {
    used += (lines[i] as string).length + 1;
    i += 1;
  }
  const head = lines.slice(0, i);
  if (i === 0) {
    // Not even the first line fits: its beginning.
    head.push([...(lines[0] ?? "")].slice(0, Math.max(first - 1, 0)).join(""));
    i = 1;
  }
  let j = lines.length;
  used = 0;
  while (j > Math.max(i, gap) && used + (lines[j - 1] as string).length + 1 <= room - first) {
    used += (lines[j - 1] as string).length + 1;
    j -= 1;
  }
  return [...head, MORE, ...lines.slice(j)];
}

/** `budget` shared between streams of these sizes: a short one takes what it needs, the others share the rest. */
function shares(sizes: number[], budget: number): number[] {
  const out = sizes.map(() => 0);
  const order = sizes.map((_, i) => i).sort((a, b) => (sizes[a] as number) - (sizes[b] as number));
  let left = budget;
  for (const [k, i] of order.entries()) {
    out[i] = Math.min(sizes[i] as number, Math.floor(left / (order.length - k)));
    left -= out[i] as number;
  }
  return out;
}

/**
 * The streams as a failed call shows them: each begins with its first lines,
 * so a long stdout cannot push the first lines of stderr out; at most
 * OUTPUT_MAX characters in all.
 */
export function failedOf(parts: Printed[]): string {
  const all = parts.map(linesOf);
  const give = shares(
    all.map((a) => (a.gap < 0 ? size(a.lines) : Number.MAX_SAFE_INTEGER)),
    FAILED_MAX,
  );
  return activity.output(all.flatMap((a, i) => excerpt(a, give[i] as number)).join("\n"));
}

/** A call's output as its entry shows it: empty when there is nothing to show. */
export function shown(said: Said, failed: boolean): string {
  // A terminal's output was never shown for a command that runs or ended well; that stays.
  if (!failed) return said.stream ? "" : endOf(said.parts);
  const text = failedOf(said.parts);
  if (text.trim() !== "") return text;
  // A command that failed without a word still says how it ended.
  return said.code !== undefined && said.code !== 0 ? `Exit code ${said.code}` : "";
}
