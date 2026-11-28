/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Comment writes and exact quote resolution against the original field text
// (crates/hitmeup-proto/src/comments.rs). Offsets count Unicode scalar values
// (code points), not UTF-16 units; ranges are half-open.

import { z } from "zod";

/** Includes worst-case JSON escaping of 32 full-size answers. */
export const ANSWERS_BYTES = 1024 * 1024;
/** Includes 32 full spec anchors, original locations and bounded history. */
export const RETURN_BYTES = 16 * 1024 * 1024;

const offset = z.number().int().min(0);
/** An Option of Rust: missing or null on the wire, null here. */
const maybe = <T extends z.ZodType>(t: T) => t.nullable().default(null);

export const Range = z.strictObject({ start: offset, end: offset });
export const Anchor = z.strictObject({ target: z.string(), quote: z.string(), range: Range });
export const Draft = z.strictObject({
  thread_id: maybe(z.string()),
  anchor: maybe(Anchor),
  body: z.string(),
});
export const Replacement = z.strictObject({
  target: z.string(),
  quote: z.string(),
  occurrence: maybe(offset),
  range: maybe(Range),
});
export const Disposition = z.enum(["done", "not_done"]);
export const Answer = z.strictObject({
  id: z.string(),
  disposition: Disposition,
  reason: z.string(),
  replacement: maybe(Replacement),
});

export type Range = z.infer<typeof Range>;
export type Anchor = z.infer<typeof Anchor>;
export type Draft = z.infer<typeof Draft>;
export type Replacement = z.infer<typeof Replacement>;
export type Disposition = z.infer<typeof Disposition>;
export type Answer = z.infer<typeof Answer>;

/** Field texts by name; a Map, so that no field name reaches a prototype. */
export type Fields = ReadonlyMap<string, string>;

const scalars = (s: string) => [...s].length;
const text = (value: string, max: number) =>
  value.trim() !== "" && !value.includes("\0") && scalars(value) <= max;
const encoder = new TextEncoder();
const id = (value: string) =>
  value !== "" && encoder.encode(value).length <= 128 && !/[\p{Cc}\s]/u.test(value);

function exactRange(source: string, quote: string, range: Range): boolean {
  const chars = [...source];
  return (
    range.start < range.end &&
    range.end <= chars.length &&
    chars.slice(range.start, range.end).join("") === quote
  );
}

/** Why `drafts` cannot be written against `fields`; undefined if they can. */
export function draftsError(drafts: readonly Draft[], fields: Fields): string | undefined {
  if (drafts.length > 32) return "at most 32 drafts are allowed";
  const threads = new Set<string>();
  for (const d of drafts) {
    if (!text(d.body, 2000)) return "invalid comment body";
    if (d.thread_id !== null && d.anchor === null && id(d.thread_id) && !threads.has(d.thread_id)) {
      threads.add(d.thread_id);
    } else if (d.thread_id === null && d.anchor !== null) {
      const a = d.anchor;
      const source = fields.get(a.target);
      if (
        !text(a.target, 160) ||
        a.quote === "" ||
        a.quote.includes("\0") ||
        source === undefined ||
        !exactRange(source, a.quote, a.range)
      ) {
        return "invalid or stale comment anchor";
      }
    } else {
      return "a draft needs either a new anchor or a unique reply thread id";
    }
  }
  return undefined;
}

/** Why `answers` do not answer exactly the `expected` ids; undefined if they do. */
export function answersError(
  answers: readonly Answer[],
  expected: readonly string[],
): string | undefined {
  if (answers.length > 32 || expected.length > 32) return "at most 32 answers are allowed";
  const ids = new Set(expected);
  if (ids.size !== expected.length || !expected.every(id)) {
    return "invalid or duplicate expected id";
  }
  const seen = new Set<string>();
  for (const a of answers) {
    if (!id(a.id) || !ids.has(a.id) || seen.has(a.id)) {
      return "invalid, duplicate or foreign answer id";
    }
    seen.add(a.id);
    if (!text(a.reason, 2000)) return "invalid answer reason";
    const r = a.replacement;
    // An unusable location only detaches the answer; its conversation stays.
    if (
      r !== null &&
      (scalars(r.target) > 160 ||
        scalars(r.quote) > 2000 ||
        r.target.includes("\0") ||
        r.quote.includes("\0"))
    ) {
      return "invalid replacement";
    }
  }
  return seen.size === ids.size ? undefined : "missing answer id";
}

/**
 * The anchor of `r` in its field, counting even overlapping occurrences of
 * the quote; undefined when it is missing, ambiguous or stale.
 */
export function resolve(r: Replacement, fields: Fields): Anchor | undefined {
  if (!text(r.target, 160) || !text(r.quote, 2000)) return undefined;
  const source = fields.get(r.target);
  if (source === undefined) return undefined;
  const starts: number[] = [];
  let scalar = 0;
  for (let unit = 0; unit < source.length; scalar++) {
    if (source.startsWith(r.quote, unit)) starts.push(scalar);
    unit += (source.codePointAt(unit) as number) > 0xffff ? 2 : 1;
  }
  let start: number | undefined;
  if (r.occurrence !== null) start = r.occurrence > 0 ? starts[r.occurrence - 1] : undefined;
  else if (starts.length === 1) start = starts[0];
  if (start === undefined) return undefined;
  const range = { start, end: start + scalars(r.quote) };
  if (r.range !== null && (r.range.start !== range.start || r.range.end !== range.end)) {
    return undefined;
  }
  return { target: r.target, quote: r.quote, range };
}
