/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The things for you as rows (crates/hitmeup-desktop-core/src/live_rows.rs):
// made the same way from an inbox item and from a notice (the one safe
// preview, proto `preview`), and kept oldest first by when the message was
// written.

// The one file, not the package: the window bundles this (view.ts).
import { preview } from "@hitmeup/proto/src/preview.ts";

/** A JSON value as the server sends it. */
export type Json = Record<string, unknown>;

/** One thing for you. */
export interface ForYou {
  /** Its project. */
  project_id: string;
  /** The message. */
  message_id: string;
  /** The chat's name as shown (`ops`, `dm`). */
  chat: string;
  /** Who sent it, by name. */
  from: string | null;
  /** One safe line of it. */
  preview: string;
  /** Why it came to you (`dm`, `mention`, …). */
  reason: string | null;
  /** When it was written (ms), for the order. */
  at_ms: number;
  /** Its place in its project, for the order within one millisecond. */
  seq: number;
}

/** `v[k]` of an object, else undefined. */
export const at = (v: unknown, k: string): unknown =>
  v !== null && typeof v === "object" ? (v as Json)[k] : undefined;

/** A string, else "". */
export const s = (v: unknown): string => (typeof v === "string" ? v : "");

const opt = (v: unknown): string | null => (typeof v === "string" ? v : null);
const int = (v: unknown): number => (Number.isSafeInteger(v) ? (v as number) : 0);

const RFC3339 = /^(-?\d+)-(\d+)-(\d+)T(\d+):(\d+):(\d+)(?:\.(\d*))?Z$/;

/**
 * Unix ms of an RFC 3339 UTC time (`2026-11-17T12:00:00Z`, with or without a
 * fraction); 0 if it is not one. Fields out of range are taken as numbers,
 * as the Rust parser does (Howard Hinnant's days from the civil date).
 */
export function rfc3339Ms(t: string): number {
  const m = RFC3339.exec(t);
  if (m === null) return 0;
  const [y0, mo, day, hh, mm, ss] = m.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const ms = Number(`${m[7] ?? ""}000`.slice(0, 3));
  const y = mo <= 2 ? y0 - 1 : y0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.trunc((153 * (mo > 2 ? mo - 3 : mo + 9) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.trunc(yoe / 4) - Math.trunc(yoe / 100) + doy;
  const days = era * 146_097 + doe - 719_468;
  return ((days * 24 + hh) * 60 + mm) * 60_000 + ss * 1000 + ms;
}

/** The row of inbox item `i`, if it is work for you now. */
export function fromItem(i: unknown): ForYou | undefined {
  const m = at(i, "message");
  const work =
    at(i, "attention") === "wake" &&
    (at(i, "retired") ?? null) === null &&
    at(i, "state") !== "acked" &&
    (at(m, "deleted") ?? null) === null;
  if (!work) return undefined;
  return {
    project_id: s(at(m, "project_id")),
    message_id: s(at(m, "id")),
    chat: s(at(at(m, "chat"), "name")),
    from: opt(at(at(m, "from"), "name")),
    preview: preview(s(at(m, "body"))),
    reason: opt(at(i, "reason")),
    at_ms: rfc3339Ms(s(at(m, "created_at"))),
    seq: int(at(m, "seq")),
  };
}

/** The row of notice `n`. */
export function fromNotice(n: unknown): ForYou {
  return {
    project_id: s(at(n, "project_id")),
    message_id: s(at(n, "message_id")),
    chat: s(at(n, "chat")),
    from: opt(at(n, "from_name")),
    // Made safe here too, whatever the server sent.
    preview: preview(s(at(n, "preview"))),
    reason: opt(at(n, "reason")),
    at_ms: rfc3339Ms(s(at(n, "created_at"))),
    seq: int(at(n, "seq")),
  };
}

/** Whether row `a` comes before or with `b`: by time, project, then seq. */
function notAfter(a: ForYou, b: ForYou): boolean {
  if (a.at_ms !== b.at_ms) return a.at_ms < b.at_ms;
  if (a.project_id !== b.project_id) return a.project_id < b.project_id;
  return a.seq <= b.seq;
}

/** Put `f` into `rows` in order, unless it is there: whether it was new. */
export function insert(rows: ForYou[], f: ForYou): boolean {
  if (rows.some((x) => x.project_id === f.project_id && x.message_id === f.message_id)) {
    return false;
  }
  let i = 0;
  while (i < rows.length && notAfter(rows[i] as ForYou, f)) i++;
  rows.splice(i, 0, f);
  return true;
}

/** Take message view `m`'s current text and sender into its row, if any: whether one changed. */
export function refresh(rows: ForYou[], m: unknown): boolean {
  const pid = s(at(m, "project_id"));
  const id = s(at(m, "id"));
  const row = rows.find((x) => x.project_id === pid && x.message_id === id);
  if (row === undefined) return false;
  const before = JSON.stringify(row);
  row.preview = preview(s(at(m, "body")));
  const from = at(at(m, "from"), "name");
  if (typeof from === "string") row.from = from;
  return JSON.stringify(row) !== before;
}
