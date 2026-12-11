/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Small readers the activity feed shares: loose JSON access and the ACP
// tool-call vocabulary.

import type { activity } from "@hitmeup/proto";
import type { Heard } from "./run-activity-output.ts";

type Kind = activity.Kind;
type State = activity.State;

/** An ACP tool call's kind as an entry's kind; any other is "other" (`think` is skipped). */
export const ACP_KINDS = new Map<string, Kind>([
  ["read", "read"],
  ["fetch", "read"],
  ["edit", "edit"],
  ["delete", "edit"],
  ["move", "edit"],
  ["search", "search"],
  ["execute", "command"],
]);

/** The text of a tool result: a string, or the text parts of a list. */
export function textOf(v: unknown): string {
  if (typeof v === "string") return v;
  if (!Array.isArray(v)) return "";
  return v
    .map((p) => {
      if (typeof p === "string") return p;
      return typeof p?.text === "string" ? p.text : undefined;
    })
    .filter((t): t is string => t !== undefined)
    .join("\n");
}

type J = Record<string, unknown>;
export const o = (v: unknown): J =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as J) : {};
export const s = (v: unknown, k: string) =>
  typeof o(v)[k] === "string" ? (o(v)[k] as string) : "";
export const arr = (v: unknown) => (Array.isArray(v) ? (v as unknown[]) : []);
export const firstLine = (t: string) => t.split("\n").find((l) => l.trim() !== "");

/** A title without the backticks some adapters put around a command. */
export const bare = (t: string) =>
  t
    .trim()
    .replace(/^`+|`+$/g, "")
    .trim();
/** Only a tool's name: one word with no path, such as "Terminal". */
export const generic = (t: string) => t !== "" && !/[ /.*]/.test(t);

export function acpState(v: unknown): State | undefined {
  if (v === "pending" || v === "in_progress") return "running";
  if (v === "completed") return "done";
  if (v === "failed") return "failed";
  return undefined;
}

/**
 * What an ACP tool call did, from its input; else its title when more than a
 * tool's name. `rel`: a path as the Run's checkout names it.
 */
export function acpWhat(kind: Kind, u: unknown, rel: (p: string) => string): string | undefined {
  const relWords = (t: string) => t.split(" ").map(rel).join(" ");
  const raw = o(u).rawInput;
  const v = (k: string) => {
    const x = o(raw)[k];
    return typeof x === "string" && x.trim() !== "" ? x : undefined;
  };
  let found: string | undefined;
  if (kind === "command") {
    const c = o(raw).command;
    // A command as argv (its words) or as one string.
    let line = typeof c === "string" ? c : undefined;
    if (Array.isArray(c)) {
      const w = c.filter((x): x is string => typeof x === "string");
      line = w.length > 0 ? w.join(" ") : undefined;
    }
    found = line === undefined ? undefined : relWords(line.trim());
  } else if (kind === "read" || kind === "edit") {
    const p = s(arr(o(u).locations)[0], "path") || v("file_path") || v("path");
    found = p === undefined || p === "" ? undefined : rel(p);
  } else if (kind === "search") {
    found = v("pattern") ?? v("query");
  }
  if (found !== undefined && found !== "") return found;
  const t = o(u).title;
  if (typeof t !== "string") return undefined;
  const b = bare(t);
  return generic(b) ? undefined : relWords(b);
}

/** What a Codex item tells of its command's output. */
export const codexSaid = (item: J): Heard => ({
  ...(typeof item.aggregated_output === "string" ? { whole: [item.aggregated_output] } : {}),
  ...(typeof item.exit_code === "number" ? { code: item.exit_code } : {}),
});

/** The fields of an ACP raw output that are a stream each, in the order an entry shows them. */
const RAW_STREAMS = ["output", "stdout", "stderr", "error", "message"];

/**
 * What an ACP tool call tells of its output. Claude's adapter gives a result
 * as content blocks. Codex's gives a command's output only as its terminal's
 * (`_meta.terminal_output_delta`, piece by piece) and its exit code in
 * `_meta.terminal_exit`. Others give a raw output: a string, or an object
 * with a field for each stream.
 */
export function acpSaid(u: unknown): Heard {
  const meta = o(o(u)._meta);
  const raw = o(u).rawOutput;
  const code = [o(meta.terminal_exit).exit_code, o(raw).exit_code].find(
    (c): c is number => typeof c === "number",
  );
  const data = o(meta.terminal_output_delta ?? meta.terminal_output).data;
  const blocks = arr(o(u).content)
    .map((c) => s(o(c).content, "text"))
    .filter((t) => t !== "");
  const field = (k: string) => {
    const x = o(raw)[k];
    return typeof x === "string" ? x : s(x, "message");
  };
  let whole = RAW_STREAMS.map(field).filter((x) => x !== "");
  if (blocks.length > 0) whole = [blocks.join("\n")];
  else if (typeof raw === "string") whole = [raw];
  return {
    ...(whole.length > 0 ? { whole } : {}),
    ...(typeof data === "string" ? { more: data } : {}),
    ...(code !== undefined ? { code } : {}),
  };
}
