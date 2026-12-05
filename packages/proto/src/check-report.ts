/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a card says of a failed check and of a conflict: the command, the exit
// code and the end of the output (bounded, masked line by line with the rule
// of the Run notes, without control characters), and the conflicted files with
// the base the candidate did not merge with.

import { mask } from "./mask.ts";

/** The most output lines a failed check shows. */
export const OUTPUT_LINES = 40;
/** The most characters of one output line a failed check shows. */
export const LINE_CHARS = 600;

/** `s` with each control character (an escape, a bell) turned into a space. */
const clean = (s: string) => s.replace(/\p{Cc}/gu, " ");

/** One failed or stopped check as a card shows it. */
export interface Failed {
  argv: string[];
  /** Null when the command was stopped before it gave a code. */
  exit: number | null;
  stopped: boolean;
  /** The last lines of its output: masked, one safe line each. */
  output: string[];
  /** Whether any of its output is not shown: earlier lines, the end of long lines, or what was cut before it was kept. */
  truncated: boolean;
  /** How many shown lines were shortened to LINE_CHARS characters. */
  chars_cut: number;
  /** Whether the Queue cut the output before it was kept (earlier output is lost). */
  tail_cut: boolean;
  /** How many earlier lines are not shown. */
  lines_cut: number;
}

/** The conflicted files of one base the candidate did not merge with. */
export interface Conflicted {
  base: string;
  files: string[];
}

/** The last `max` non-empty lines of `tail`, masked and clean, and how many earlier ones are left out. */
export function endOf(
  tail: string,
  max = OUTPUT_LINES,
): { lines: string[]; cut: number; wide: number } {
  const all = tail
    .split("\n")
    .map((l) => l.replace(/\r$/, ""))
    .filter((l) => l.trim() !== "");
  const kept = all.slice(Math.max(0, all.length - max));
  let wide = 0;
  const lines = kept.map((l) => {
    const chars = [...clean(mask(l))];
    if (chars.length > LINE_CHARS) wide += 1;
    return chars.slice(0, LINE_CHARS).join("");
  });
  return { lines, cut: all.length - kept.length, wide };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** The checks of a facts object that did not pass (a skipped one is not among them). */
export function failed(checks: unknown, max = OUTPUT_LINES): Failed[] {
  const out: Failed[] = [];
  for (const c of Array.isArray(checks) ? checks : []) {
    if (!isObject(c) || c.skipped === true || c.exit === 0) continue;
    const { lines, cut, wide } = endOf(typeof c.tail === "string" ? c.tail : "", max);
    const argv = Array.isArray(c.argv)
      ? c.argv.filter((a): a is string => typeof a === "string")
      : [];
    const exit = typeof c.exit === "number" ? c.exit : null;
    out.push({
      argv: argv.map((a) => clean(mask(a))),
      exit,
      stopped: exit === null,
      output: lines,
      truncated: cut > 0 || wide > 0 || c.tail_cut === true,
      lines_cut: cut,
      chars_cut: wide,
      tail_cut: c.tail_cut === true,
    });
  }
  return out;
}

/** The conflicted files and bases of conflict evidence (null or empty: none named). */
export function conflicted(evidence: unknown): Conflicted[] {
  const out: Conflicted[] = [];
  for (const d of Array.isArray(evidence) ? evidence : []) {
    if (!isObject(d) || typeof d.base !== "string" || !Array.isArray(d.paths)) continue;
    out.push({ base: d.base, files: d.paths.filter((p): p is string => typeof p === "string") });
  }
  return out;
}
