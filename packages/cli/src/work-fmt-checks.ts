/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The checks of a Run, the conflict of a candidate and the Queue's refusal as
// text. A check that did not pass shows its command, its exit code and the
// last OUTPUT_LINES lines of its output (masked like the Run notes), with a
// mark when earlier lines are cut; a passed check shows the last three lines,
// a skipped one none. The candidate controls all of it: one safe, indented
// line for each line.

import { checkReport } from "@hitmeup/proto";
import { at, type Json, list, maybeStr, str } from "./json.ts";
import { arg, line } from "./msgfmt.ts";

const SHORT = 3;

/** What of an output is not shown: earlier lines, the end of long lines, output cut before it was kept. */
interface Cuts {
  lines: number;
  wide: number;
  tail: boolean;
}

const NONE: Cuts = { lines: 0, wide: 0, tail: false };

/** How one check command ended. */
function checkHow(exit: number | null, skipped: boolean): string {
  if (exit === 0 && !skipped) return "passed";
  if (exit !== null) return `failed (${exit})`;
  return skipped ? "not run" : "stopped";
}

/** The marked lines of an output: a mark for the cut ones first, then each line. */
function outputLines(lines: readonly string[], cuts: Cuts): string {
  let out = "";
  const marks: string[] = [];
  if (cuts.lines > 0) {
    const n = cuts.lines;
    marks.push(`${n} earlier line${n === 1 ? "" : "s"} cut, the last ${lines.length} shown`);
  }
  if (cuts.wide > 0) {
    const n = cuts.wide;
    marks.push(`${n} long line${n === 1 ? "" : "s"} cut to ${checkReport.LINE_CHARS} characters`);
  }
  if (cuts.tail) marks.push("earlier output was cut before it was kept");
  if (marks.length > 0) out += `    | … ${marks.join("; ")}\n`;
  for (const l of lines) out += `    | ${line(l, checkReport.LINE_CHARS)}\n`;
  return out;
}

/** The first line of a check: how it ended and its command. */
const head = (exit: number | null, skipped: boolean, argv: readonly string[]) =>
  `  ${checkHow(exit, skipped)}: ${line(argv.map(arg).join(" "), 200)}\n`;

/** The checks of a Run: how each ended; the end of the output of those that did not pass. */
export function checks(items: Json): string {
  let out = "";
  for (const c of Array.isArray(items) ? items : []) {
    const argv = list(c, "argv").map((a) => (typeof a === "string" ? a : ""));
    const code = at(c, "exit");
    const exit = typeof code === "number" ? code : null;
    const skipped = at(c, "skipped") === true;
    out += head(exit, skipped, argv);
    if (skipped) continue;
    const many = exit !== 0;
    const { lines, cut, wide } = checkReport.endOf(
      str(c, "tail"),
      many ? checkReport.OUTPUT_LINES : SHORT,
    );
    // A passed check stays short: its last lines only, no mark of a cut.
    out += outputLines(lines, many ? { lines: cut, wide, tail: at(c, "tail_cut") === true } : NONE);
  }
  return out;
}

/** The conflicted files and the base of the conflict evidence of a Run (null or empty: nothing). */
export function conflicts(evidence: Json): string {
  let out = "";
  for (const c of checkReport.conflicted(evidence)) {
    const n = c.files.length;
    out += `  conflict: the candidate did not merge with base ${line(c.base, 64)}, ${n} file${n === 1 ? "" : "s"}:\n`;
    for (const f of c.files) out += `    - ${line(f, 300)}\n`;
  }
  return out;
}

/** The Queue's refusal of a candidate: its failed checks and its conflict, as the Ticket carries them. */
export function refusal(v: Json): string | undefined {
  if (v === null || v === undefined || typeof v !== "object") return undefined;
  let out = "";
  for (const f of list(v, "failed_checks")) {
    const code = at(f, "exit");
    const argv = list(f, "argv").map((a) => (typeof a === "string" ? a : ""));
    const lines = list(f, "output").map((l) => (typeof l === "string" ? l : ""));
    const cut = at(f, "lines_cut");
    const wide = at(f, "chars_cut");
    out += head(typeof code === "number" ? code : null, false, argv);
    out += outputLines(lines, {
      lines: typeof cut === "number" ? cut : 0,
      wide: typeof wide === "number" ? wide : 0,
      tail: at(f, "tail_cut") === true,
    });
  }
  out += conflicts(
    list(v, "conflict").map((c) => ({ base: at(c, "base"), paths: at(c, "files") })),
  );
  if (out === "") return undefined;
  const run = maybeStr(v, "candidate");
  const who = run === undefined ? "" : ` (candidate run ${[...run].slice(0, 8).join("")})`;
  return `Queue refused the candidate${who}:\n${out}`;
}
