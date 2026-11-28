/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A hosted run's reply (crates/hmu/src/host_reply.rs): its output as the
// message, at most a message's length, a longer answer attached in full.
//
// The server wakes by the message's text, so the cut message must wake
// exactly whom the whole answer mentions: the head is cut at a space, never
// inside a token or inside code, and never mentions anyone the answer does
// not; the mentions the head lacks follow it, each one that fits.
//
// Also here: how the host reads a failure (passing, transient, unknown, for
// good) and the wait while the server is away.

import { ClientError, gatewayDown } from "@hitmeup/client";
import { BODY_CHARS, type Mention, parseMentions } from "@hitmeup/proto";
import { EXIT_AUTH } from "./env.ts";
import type { Failure } from "./failure.ts";

/** What one run produced. */
export interface RunOut {
  text: string;
  failed?: string;
}

/** A message's length limit (characters): the server's. */
export const MAX_BODY = BODY_CHARS;

/** What ends a cut message. */
const CUT = " … (full answer attached)";

const chars = (s: string) => [...s].length;
const WHITE = /^\p{White_Space}$/u;

/** The reply body and, if the answer is longer, the full text to attach. */
export function replyParts(out: RunOut, max = MAX_BODY): [string, string | undefined] {
  const text =
    out.failed !== undefined
      ? `hosted run: ${out.failed}`
      : out.text === ""
        ? "hosted run: no output"
        : out.text;
  if (chars(text) <= max) return [text, undefined];
  const all = parseMentions(text);
  const cut = chars(CUT);
  // The head's share the mentions may never take.
  const minHead = Math.floor(max / 3);
  // First pass: room for every mention, the head what is left.
  const first = fit(all, max - cut - minHead);
  const head = safeHead(text, max - cut - chars(first), all);
  // Second pass: only the mentions the head lacks, in the room left.
  const has = parseMentions(head);
  const missing = all.filter((m) => !has.some((h) => same(h, m)));
  const tail = fit(missing, max - cut - chars(head));
  return [`${head}${CUT}${tail}`, text];
}

const same = (a: Mention, b: Mention) =>
  a.kind === b.kind &&
  a.name === b.name &&
  (a.kind === "role" || a.project === (b as typeof a).project);

/** A mention as written. */
function said(m: Mention): string {
  if (m.kind === "role") return `%${m.name}`;
  return m.project === null ? `@${m.name}` : `@${m.project}/${m.name}`;
}

/** Each of `ms` that still fits in `room`, as ` @a %b` (one too long is skipped). */
function fit(ms: Mention[], room: number): string {
  let out = "";
  for (const m of ms) {
    const t = ` ${said(m)}`;
    if (chars(out) + chars(t) <= room) out += t;
  }
  return out;
}

/**
 * The longest start of `text` within `limit` characters that ends at a
 * space, closes every code span it opens and mentions only from `allowed`.
 */
function safeHead(text: string, limit: number, allowed: Mention[]): string {
  const cps = [...text];
  const end = Math.min(limit, cps.length);
  const cuts: number[] = [];
  for (let i = 0; i < end; i++) if (WHITE.test(cps[i] as string)) cuts.push(i);
  // The whole prefix counts when the text itself breaks right after it.
  if (end < cps.length && WHITE.test(cps[end] as string)) cuts.push(end);
  for (let k = cuts.length - 1; k >= 0; k--) {
    const head = cps
      .slice(0, cuts[k])
      .join("")
      .replace(/\p{White_Space}+$/u, "");
    if (closed(head) && parseMentions(head).every((m) => allowed.some((a) => same(a, m))))
      return head;
  }
  return "";
}

/** Whether `s` closes every fence and inline code span it opens. */
function closed(s: string): boolean {
  const parts = s.split("```");
  return (
    parts.length % 2 === 1 &&
    parts.every((p, i) => i % 2 === 1 || (p.split("`").length - 1) % 2 === 0)
  );
}

/** Refusals of a reply that end its message unanswered: the reply itself can never be sent. */
const UNANSWERABLE = ["loop_guard.max_hops", "style.sentence_too_long"];

/** Whether the server refused a reply for good, by its code. */
export const refusedForGood = (e: ClientError) =>
  e.server !== undefined && UNANSWERABLE.includes(e.server.code);

/** The longest wait between tries while the server is unreachable (ms). */
export const DOWN_MAX = 30_000;

/**
 * Whether failure `f` passes by itself, so the host waits it out: the
 * server not reached, or a refusal it marks retryable. A login that is no
 * longer valid never does.
 */
export const passing = (f: Failure) =>
  f.code !== EXIT_AUTH &&
  (f.errorCode === "client.transport" ||
    (f.errorCode === "client.protocol" && gatewayDown(f.message)) ||
    f.server?.retryable === true);

/** The same for a client error: the server not reached, or a retryable refusal. */
export const transient = (e: ClientError) =>
  !e.isAuth && (e.kind === "transport" || e.gatewayDown || e.server?.retryable === true);

/**
 * Whether a send that ended with `e` may have been kept all the same: no
 * answer from the server, or a 5xx. A typed refusal (4xx) kept nothing.
 */
export const unknown = (e: ClientError) =>
  e.server !== undefined ? e.server.status >= 500 : e.kind !== "config";

/** The wait after `last` (none: the first) while the server is down (ms). */
export const nextWait = (last?: number) =>
  last === undefined ? 2000 : Math.min(last * 2, DOWN_MAX);

/**
 * What the server's answer `v` to a sent reply proves: the reply is there
 * (false), or it is a proposal (true). A success naming neither proves
 * nothing and reads as no answer.
 */
export function receipt(v: unknown): boolean {
  const named = (what: string) => {
    const id = (v as Record<string, { id?: unknown } | undefined> | null)?.[what]?.id;
    return typeof id === "string" && id.trim() !== "";
  };
  if (named("message")) return false;
  if (named("proposal")) return true;
  throw ClientError.protocol("a success that names no message and no proposal");
}

/** Whether the server refused with `f` for good: a typed 4xx, neither to retry nor about the sign-in. */
export const forGood = (f: Failure) =>
  f.code !== EXIT_AUTH &&
  f.server !== undefined &&
  f.server.status >= 400 &&
  f.server.status < 500 &&
  !f.server.retryable;
