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

/** What an ACP tool call said: its content blocks' text, else its raw output. */
export function acpSaid(u: unknown): string | undefined {
  const blocks = arr(o(u).content)
    .map((c) => s(o(c).content, "text"))
    .filter((t) => t !== "");
  if (blocks.length > 0) return blocks.join("\n");
  const raw = o(u).rawOutput;
  if (typeof raw === "string") return raw;
  const field = (k: string) => {
    const x = o(raw)[k];
    return typeof x === "string" ? x : s(x, "message");
  };
  const parts = ["output", "stdout", "stderr", "error", "message"]
    .map(field)
    .filter((x) => x !== "");
  return parts.length > 0 ? parts.join("\n") : undefined;
}
