/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a shaping agent returns, questions or a draft plan, and the owner's
// answer to its questions (crates/hitmeup-proto/src/shape.rs). Exported as
// the `shape` namespace; the limits are in shape-limits.ts.

import { z } from "zod";
import {
  CRITERIA_MAX,
  CRITERION_MAX,
  PLAN_MAX,
  SHAPE_BYTES,
  SPEC_MAX,
  TEXT_MAX,
  TITLE_MAX,
  WAITS_FOR_MAX,
} from "./shape-limits.ts";

const count = z.number().int().min(0);

export const Question = z.strictObject({
  text: z.string(),
  options: z.array(z.string()),
  /** The recommended option, starting at 1. */
  recommended: count,
});
export const PlanTicket = z.strictObject({
  title: z.string(),
  text: z.string().default(""),
  criteria: z.array(z.string()),
  profile: z.string(),
  /** Other entries in this plan, starting at 1. */
  blocked_by: z.array(count).default(() => []),
  /** Names (`code#n`) of Tickets of other Requests; checked by planError. */
  waits_for: z.array(z.string()).default(() => []),
});
export const ShapeResultShape = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("questions"), questions: z.array(Question) }),
  // A Request that came from another project may be answered without work.
  z.strictObject({ kind: z.literal("answer"), text: z.string() }),
  z.strictObject({
    kind: z.literal("draft"),
    spec: z.string(),
    assumptions: z.array(z.string()).default(() => []),
    tickets: z.array(PlanTicket),
  }),
]);
export const Answer = z.strictObject({
  round: z.number().int(),
  if_rev: z.number().int(),
  choices: z.string().nullable().default(null),
  recommended: z.boolean().default(false),
});

export type Question = z.infer<typeof Question>;
export type PlanTicket = z.infer<typeof PlanTicket>;
export type ShapeResult = z.infer<typeof ShapeResultShape>;
export type Answer = z.infer<typeof Answer>;

const encoder = new TextEncoder();
const chars = (s: string) => [...s].length;
const limits = (text: string, max: number, empty: boolean) =>
  (empty || text.trim() !== "") && chars(text) <= max && !text.includes("\0");

/** The spec as a Ticket text: the spec, then its assumptions as a list. */
export function specText(spec: string, assumptions: readonly string[]): string {
  let text = spec.trim();
  if (assumptions.length > 0) {
    text += "\n\n## Assumptions\n";
    for (const a of assumptions) text += `- ${a.trim()}\n`;
  }
  return text;
}

/** The JSON Rust writes for `r`: the tag first, the fields in order. */
function wire(r: ShapeResult): unknown {
  if (r.kind === "questions") {
    return {
      kind: r.kind,
      questions: r.questions.map(({ text, options, recommended }) => ({
        text,
        options,
        recommended,
      })),
    };
  }
  if (r.kind === "answer") return { kind: r.kind, text: r.text };
  return {
    kind: r.kind,
    spec: r.spec,
    assumptions: r.assumptions,
    tickets: r.tickets.map(({ title, text, criteria, profile, blocked_by, waits_for }) => ({
      title,
      text,
      criteria,
      profile,
      blocked_by,
      ...((waits_for ?? []).length > 0 ? { waits_for } : {}),
    })),
  };
}

/** The first rule `r` breaks, in the Rust words; undefined if none. */
export function shapeResultError(r: ShapeResult): string | undefined {
  if (r.kind === "questions") {
    const q = r.questions;
    const bad =
      q.length < 1 ||
      q.length > 6 ||
      q.some(
        (x) =>
          !limits(x.text, 240, false) ||
          x.options.length < 2 ||
          x.options.length > 5 ||
          x.recommended < 1 ||
          x.recommended > x.options.length ||
          x.options.some((s) => !limits(s, 150, false)),
      );
    if (bad) {
      return "Give up to six questions with two to five short options and one recommendation each.";
    }
  } else if (r.kind === "answer") {
    if (!limits(r.text, TEXT_MAX, false)) {
      return "Give an answer of one to 16000 characters.";
    }
  } else {
    if (
      !limits(r.spec, SPEC_MAX, false) ||
      r.assumptions.length > 20 ||
      r.assumptions.some((s) => !limits(s, 500, false)) ||
      !limits(specText(r.spec, r.assumptions), SPEC_MAX, false)
    ) {
      return "The spec and its assumptions need to fit the spec limit.";
    }
    const e = planError(r.tickets);
    if (e) return e;
  }
  return encoder.encode(JSON.stringify(wire(r))).length > SHAPE_BYTES
    ? "The shape result is too large."
    : undefined;
}

export const ShapeResult = ShapeResultShape.superRefine((r, ctx) => {
  const e = shapeResultError(r);
  if (e) ctx.addIssue({ code: "custom", message: e });
});

function textError(n: number, field: string, value: string, max: number, empty: boolean) {
  if (!empty && value.trim() === "") return `Plan Ticket ${n} ${field} must not be blank.`;
  if (chars(value) > max) return `Plan Ticket ${n} ${field} must be at most ${max} characters.`;
  if (value.includes("\0")) return `Plan Ticket ${n} ${field} must not contain NUL characters.`;
  return undefined;
}

function ticketError(t: PlanTicket, n: number, total: number): string | undefined {
  const text =
    textError(n, "title", t.title, TITLE_MAX, false) ??
    textError(n, "text", t.text, TEXT_MAX, true);
  if (text) return text;
  if (t.criteria.length < 1 || t.criteria.length > CRITERIA_MAX) {
    return `Plan Ticket ${n} criteria must contain 1 to ${CRITERIA_MAX} entries.`;
  }
  for (const [j, c] of t.criteria.entries()) {
    const e = textError(n, `criteria[${j + 1}]`, c, CRITERION_MAX, false);
    if (e) return e;
  }
  const profileBytes = encoder.encode(t.profile).length;
  if (profileBytes < 1 || profileBytes > 40) {
    return `Plan Ticket ${n} profile must contain 1 to 40 bytes.`;
  }
  if (!/^[a-z0-9-]+$/.test(t.profile)) {
    return `Plan Ticket ${n} profile must contain only lowercase ASCII letters, digits or hyphens.`;
  }
  const blockers = new Set<number>();
  for (const [j, b] of t.blocked_by.entries()) {
    if (b < 1 || b > total) {
      return `Plan Ticket ${n} blocked_by[${j + 1}] must be a plan Ticket number from 1 to ${total}.`;
    }
    if (blockers.has(b)) {
      return `Plan Ticket ${n} blocked_by[${j + 1}] repeats dependency ${b}; dependencies must be unique.`;
    }
    blockers.add(b);
  }
  return waitsForError(t.waits_for ?? [], n);
}

const TICKET_NAME = /^[a-z][a-z0-9]{1,11}#[1-9][0-9]*$/;

function waitsForError(names: readonly string[], n: number): string | undefined {
  if (names.length > WAITS_FOR_MAX) {
    return `Plan Ticket ${n} waits_for must contain at most ${WAITS_FOR_MAX} entries.`;
  }
  const seen = new Set<string>();
  for (const [j, name] of names.entries()) {
    if (!TICKET_NAME.test(name)) {
      return `Plan Ticket ${n} waits_for[${j + 1}] must be a Ticket name like code#2.`;
    }
    if (seen.has(name)) {
      return `Plan Ticket ${n} waits_for[${j + 1}] repeats ${name}; names must be unique.`;
    }
    seen.add(name);
  }
  return undefined;
}

/** Why `tickets` is not a plan: bounds, then the first dependency cycle. */
export function planError(tickets: readonly PlanTicket[]): string | undefined {
  if (tickets.length < 1 || tickets.length > PLAN_MAX) return "A plan needs one to twelve Tickets.";
  for (const [i, t] of tickets.entries()) {
    const e = ticketError(t, i + 1, tickets.length);
    if (e) return e;
  }
  const ready = new Set<number>();
  for (const _ of tickets) {
    for (const [i, t] of tickets.entries()) {
      if (t.blocked_by.every((n) => ready.has(n))) ready.add(i + 1);
    }
  }
  if (ready.size === tickets.length) return undefined;
  // Following unresolved blockers eventually revisits an actual cycle member.
  const path: number[] = [];
  let current = tickets.findIndex((_, i) => !ready.has(i + 1)) + 1;
  for (;;) {
    const start = path.indexOf(current);
    if (start >= 0) {
      const cycle = [...path.slice(start), current].map((n) => `Ticket ${n}`).join(" -> ");
      return `Plan blocked_by dependency cycle: ${cycle}; remove a dependency in this cycle.`;
    }
    path.push(current);
    current = tickets[current - 1]?.blocked_by.find((n) => !ready.has(n)) as number;
  }
}

/**
 * The option chosen for each question, from 1: all recommendations, or an
 * answer line such as `1b, 2a` naming every question once.
 */
export function resolveAnswer(a: Answer, questions: readonly Question[]): number[] | string {
  if (a.recommended) {
    return a.choices === null
      ? questions.map((q) => q.recommended)
      : "Use either an answer line or all recommendations.";
  }
  const line = a.choices;
  if (line === null) return "Give an answer line or select all recommendations.";
  if (/[\r\n]/.test(line)) return "Answer on one line, for example `1b, 2a`.";
  const choices = questions.map(() => 0);
  for (const part of line
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    // Two bytes, wrapped as Rust's u8 arithmetic wraps them.
    const b = encoder.encode(part);
    if (b.length !== 2) return `Invalid choice: ${part}.`;
    const number = ((b[0] as number) - 0x31) & 0xff;
    const letter = b[1] as number;
    const lower = letter >= 0x41 && letter <= 0x5a ? letter + 0x20 : letter;
    const option = ((lower - 0x61) & 0xff) + 1;
    const q = questions[number];
    if (q === undefined || option > q.options.length || choices[number] !== 0) {
      return `Invalid or repeated choice: ${part}.`;
    }
    choices[number] = option;
  }
  const missing = choices.flatMap((n, i) => (n === 0 ? [String(i + 1)] : []));
  return missing.length > 0 ? `Answer missing for questions ${missing.join(", ")}.` : choices;
}
