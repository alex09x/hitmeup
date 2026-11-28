/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Wire data between the two projects of a delegation
// (crates/hitmeup-proto/src/delegation.rs). Exported from the package as
// the `delegation` namespace, as the Rust module path names it.

import { z } from "zod";
import { CRITERIA_MAX, CRITERION_MAX, TEXT_MAX, TITLE_MAX } from "./shape-limits.ts";

export const CONSENT_REQUIRED =
  "Linked work is paused. It needs the machine owner's consent before a plain worker can run it.";
export const VERIFY = "verify";
export const NOTE_MAX = 500;

const int = z.number().int();
/** An Option of Rust with a serde default: missing or null, null here. */
const maybe = <T extends z.ZodType>(t: T) => t.nullable().default(null);

export const Criterion = z.strictObject({ id: z.string(), text: z.string() });
export const Artifact = z.strictObject({
  head: z.string(),
  ref: z.string(),
  report: maybe(z.string()),
});
export const Brief = z.strictObject({
  title: z.string(),
  text: z.string(),
  criteria: z.array(Criterion),
  feedback: maybe(z.string()),
  previous: maybe(Artifact),
});
export const Status = z.enum(["admitted", "building", "blocked"]);

export const Event = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("offer"), brief: Brief, mapping_rev: int.default(0) }),
  z.strictObject({ kind: z.literal("status"), state: Status, reason: maybe(z.string()) }),
  z.strictObject({ kind: z.literal("result"), artifact: Artifact }),
  z.strictObject({ kind: z.literal("refused"), reason: z.string() }),
  z.strictObject({ kind: z.literal("cancel") }),
]);

export const EnvelopeShape = z.strictObject({
  from: z.string(),
  to: z.string(),
  link: z.string(),
  op: int,
  id: z.string(),
  generation: int,
  ticket_id: z.string(),
  ticket_rev: int,
  mapping: z.string(),
  expected_base: z.string(),
  event: Event,
});

export type Criterion = z.infer<typeof Criterion>;
export type Artifact = z.infer<typeof Artifact>;
export type Brief = z.infer<typeof Brief>;
export type Status = z.infer<typeof Status>;
export type Event = z.infer<typeof Event>;
export type Envelope = z.infer<typeof EnvelopeShape>;

/** A full Git object id: 40 or 64 lower-case hex digits. */
export const sha = (s: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s);
/** A binding name: 1 to 40 of a-z, 0-9 and `-`. */
export const mapping = (s: string) => /^[a-z0-9-]{1,40}$/.test(s);

export const refPrefix = (id: string, generation: number) =>
  `refs/heads/hmu/delegation/${id.replace(/[A-Z]/g, (c) => c.toLowerCase())}/${generation}/`;

const bounded = (text: string, max: number, empty: boolean) =>
  (empty || text.trim() !== "") && [...text].length <= max && !text.includes("\0");

/** A note or reason: 1 to NOTE_MAX characters. */
export const note = (text: string) => bounded(text, NOTE_MAX, false);

/** Whether `a` lies in the ref namespace of this delegation generation. */
export function artifactValid(a: Artifact, id: string, generation: number): boolean {
  const prefix = refPrefix(id, generation);
  return (
    sha(a.head) &&
    a.ref.startsWith(prefix) &&
    /^[a-z0-9]{26}$/.test(a.ref.slice(prefix.length)) &&
    (a.report === null || bounded(a.report, NOTE_MAX, true))
  );
}

function briefBad(e: Envelope, brief: Brief, mappingRev: number): boolean {
  const prev = brief.previous;
  return (
    mappingRev < 0 ||
    !bounded(brief.title, TITLE_MAX, false) ||
    !bounded(brief.text, TEXT_MAX, true) ||
    brief.criteria.length > CRITERIA_MAX ||
    brief.criteria.some((c, n) => c.id !== `c${n + 1}` || !bounded(c.text, CRITERION_MAX, false)) ||
    (brief.feedback !== null && !note(brief.feedback)) ||
    (prev !== null && (e.generation === 1 || !artifactValid(prev, e.id, e.generation - 1)))
  );
}

/** The first rule `e` breaks, in the Rust words; undefined if none. */
export function envelopeError(e: Envelope): string | undefined {
  if (
    e.op <= 0 ||
    e.generation <= 0 ||
    e.ticket_rev <= 0 ||
    !mapping(e.mapping) ||
    !sha(e.expected_base)
  ) {
    return "Invalid delegation generation, revision, binding or base.";
  }
  const ev = e.event;
  switch (ev.kind) {
    case "offer":
      return briefBad(e, ev.brief, ev.mapping_rev)
        ? "The approved brief or its evidence is invalid."
        : undefined;
    case "result":
      return artifactValid(ev.artifact, e.id, e.generation)
        ? undefined
        : "The returned artifact is not in this delegation generation's ref namespace.";
    case "refused":
      return note(ev.reason) ? undefined : "Invalid refusal reason.";
    case "status":
      return ev.reason !== null && !note(ev.reason) ? "Invalid status reason." : undefined;
    case "cancel":
      return undefined;
  }
}

export const Envelope = EnvelopeShape.superRefine((e, ctx) => {
  const m = envelopeError(e);
  if (m) ctx.addIssue({ code: "custom", message: m });
});
