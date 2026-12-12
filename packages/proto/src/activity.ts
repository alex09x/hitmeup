/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the agent of a Run is doing, as its machine reports it
// (crates/hitmeup-proto/src/activity.rs): an ordered list of short entries.
// Each entry keeps its number, so a later report of the same number updates
// it. Titles are one line: a file, a command, a query. A command keeps the
// end of its output, masked line by line (a failed one its first lines too);
// never a file's contents. Exported from the package as the `activity`
// namespace.

import { z } from "zod";
import { mask, maskRegistered } from "./mask.ts";

/** The most entries a Run keeps. */
export const MAX_ENTRIES = 2000;
/** The most entries in one report. */
export const MAX_BATCH = 100;
/** The largest report body, in bytes: a burst with output goes in parts. */
export const REPORT_BYTES = 256 * 1024;
/** The longest title, in characters. */
export const TITLE_MAX = 160;
/** The most output an entry keeps, in characters (its end, by whole lines). */
export const OUTPUT_MAX = 4000;
/** The most output a Run keeps in all, in bytes; older output goes first. */
export const RUN_OUTPUT_MAX = 400 * 1024;
/** The first line of an output whose beginning was dropped. */
export const DROPPED = "… earlier output dropped";

export const Kind = z.enum(["read", "edit", "command", "search", "message", "other"]);
export const State = z.enum(["running", "done", "failed"]);
/** Where a Run's list comes from: none means the program gives no events. */
export const Source = z.enum(["none", "claude_stream", "codex_json", "acp"]);

export const EntryShape = z.strictObject({
  /** Its place in the Run's list, from 0. The same number again updates it. */
  n: z.number().int().min(0).max(0xffff_ffff),
  /** Unix ms when it began. */
  at: z.number().int(),
  kind: Kind,
  title: z.string(),
  state: State.optional(),
  /** A command's output: its end, or an excerpt of a failed one; what `output` leaves as it is. */
  output: z.string().optional(),
});

export type Kind = z.infer<typeof Kind>;
export type State = z.infer<typeof State>;
export type Source = z.infer<typeof Source>;
export type Entry = z.infer<typeof EntryShape>;

const length = (s: string) => [...s].length;
const noControls = (s: string, keepTabs: boolean) =>
  [...s].filter((c) => (keepTabs && c === "\t") || !/\p{Cc}/u.test(c)).join("");

/** One line of output as an entry keeps it: masked, without control characters but tabs. */
export const outputLine = (l: string): string => noControls(mask(l.replace(/\r+$/, "")), true);

/**
 * The end of `s` as an entry keeps it: each line masked and without control
 * characters but tabs, at most OUTPUT_MAX characters taken by whole lines
 * from the end; when the beginning goes, the first line is DROPPED. The
 * server refuses output this would change.
 */
export function output(s: string): string {
  const lines = maskRegistered(s).replace(/\n+$/, "").split("\n").map(outputLine);
  const all = lines.reduce((sum, l) => sum + length(l) + 1, 0);
  if (all <= OUTPUT_MAX) return lines.join("\n");
  // Room for the lines after the first line that says what went.
  const budget = OUTPUT_MAX - length(DROPPED) - 1;
  const kept: string[] = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] as string;
    const n = length(line) + 1;
    if (size + n > budget) break;
    size += n;
    kept.push(line);
  }
  if (kept.length === 0) {
    // Not even the last line fits: its end.
    const last = [...(lines.at(-1) ?? "")];
    kept.push(last.slice(Math.max(0, last.length - (budget - 1))).join(""));
  }
  return `${DROPPED}\n${kept.reverse().join("\n")}`;
}

/**
 * `s` as one line, masked as a title is (the whole text at once, so a secret
 * in the word after `Authorization:` goes too), without control characters,
 * and not shortened.
 */
export function line(s: string): string {
  return noControls(mask(s).split(/\s+/u).filter(Boolean).join(" "), false);
}

/** A check's command line as a person reads it: masked as its entry title is, but whole. */
export const shown = (argv: readonly string[]): string => line(argv.join(" "));

/**
 * One line of at most TITLE_MAX characters, no control characters, and what
 * looks like a secret masked. The server refuses a title this would change.
 */
export function title(s: string): string {
  const flat = line(s);
  const chars = [...flat];
  return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX - 1).join("")}…` : flat;
}

/** The first rule `e` breaks, in the Rust words; undefined if none. */
export function entryError(e: Entry): string | undefined {
  if (e.n >= MAX_ENTRIES) return "A Run keeps at most 2000 activity entries.";
  if (e.title.trim() === "" || title(e.title) !== e.title) {
    return "An activity title is one line of at most 160 characters.";
  }
  if (e.at <= 0) return "An activity entry needs its time.";
  if (e.output !== undefined && output(e.output) !== e.output) {
    return "An entry's output is its masked end, at most 4000 characters.";
  }
  return undefined;
}

export const Entry = EntryShape.superRefine((e, ctx) => {
  const m = entryError(e);
  if (m) ctx.addIssue({ code: "custom", message: m });
});
