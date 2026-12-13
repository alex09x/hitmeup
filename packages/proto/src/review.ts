/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A reviewer's verdict on the criteria of an exact candidate, and the
// Runner's conflict evidence (crates/hitmeup-proto/src/review.rs).

import { z } from "zod";

/** Maximum UTF-8 JSON size of a Verdict, on disk and in an end request. */
export const VERDICT_BYTES = 160 * 1024;
export const PRESERVE_BASE_ID = "preserve_base";
export const PRESERVE_BASE_TEXT =
  "The resolution keeps what the base branch had in the conflicted files, except what this Ticket asks to change.";
/** Maximum serialized size of all conflict evidence, including paths and bases. */
export const CONFLICT_EVIDENCE_BYTES = 12 * 1024;

const encoder = new TextEncoder();
const jsonBytes = (v: unknown) => encoder.encode(JSON.stringify(v)).length;

/** Trusted Runner evidence for one base parent of a conflict resolution. */
export const ConflictDiff = z.object({
  base: z.string(),
  paths: z.array(z.string()),
  /** Null when the whole change could not be shown as a bounded text diff. */
  diff: z.string().nullable(),
});
export type ConflictDiff = z.infer<typeof ConflictDiff>;

/**
 * An empty list means an ordinary build; null marks evidence that cannot be
 * shown as a complete bounded diff.
 */
export const ConflictEvidence = z.array(ConflictDiff).nullable();
export type ConflictEvidence = z.infer<typeof ConflictEvidence>;

const badPath = (p: string) =>
  encoder.encode(p).length > 1024 ||
  p.includes("\0") ||
  p.split("/").some((c) => c === "" || c === "." || c === "..");

/** Why `all` is not valid evidence; undefined if it is. */
export function conflictDiffsError(all: readonly ConflictDiff[]): string | undefined {
  const bases = new Set<string>();
  for (const d of all) {
    const paths = new Set(d.paths);
    const bad =
      all.length > 4 ||
      !/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(d.base) ||
      bases.has(d.base) ||
      paths.size === 0 ||
      paths.size > 100 ||
      paths.size !== d.paths.length ||
      d.paths.some(badPath);
    if (bad) return "Invalid conflict diff evidence.";
    bases.add(d.base);
  }
  return undefined;
}

/** Whether a person must check: unavailable evidence, or a diff that could not be shown. */
export const requiresPerson = (e: ConflictEvidence) => e === null || e.some((d) => d.diff === null);

/** `e`, or null when it is invalid or larger than CONFLICT_EVIDENCE_BYTES. */
export function boundedEvidence(e: ConflictEvidence): ConflictEvidence {
  if (e === null) return null;
  const wire = e.map(({ base, paths, diff }) => ({ base, paths, diff }));
  return conflictDiffsError(e) !== undefined || jsonBytes(wire) > CONFLICT_EVIDENCE_BYTES
    ? null
    : e;
}

const diffCovers = (d: ConflictDiff, earlier: ConflictDiff) =>
  d.base === earlier.base && earlier.paths.every((p) => d.paths.includes(p));

/**
 * Whether `current` rechecks everything `previous` showed. Unavailable
 * evidence keeps the obligation for a person, so it covers anything.
 */
export const evidenceCovers = (current: ConflictEvidence, previous: ConflictEvidence) =>
  current === null || previous?.every((old) => current.some((d) => diffCovers(d, old))) === true;

export const Outcome = z.enum(["met", "not_met", "cannot_check"]);
export type Outcome = z.infer<typeof Outcome>;
export const outcomeLabel = (o: Outcome) => o.replace("_", " ");

export const Criterion = z.strictObject({
  id: z.string(),
  outcome: Outcome,
  reason: z.string().nullable().default(null),
});
export const Severity = z.enum(["critical", "minor"]);
export const SEVERITY_RULES =
  "Critical: broken behavior, data loss, a security vulnerability, a failing test, or violation of a direct Ticket requirement. " +
  "Minor: edge cases without demonstrated critical impact, style, improvements, or insufficiently checked input.";

const StoredFinding = z.strictObject({
  path: z.string(),
  line: z.number().int().min(0).max(0xffff_ffff),
  text: z.string(),
  kind: z.enum(["defect", "test", "contract"]).optional(),
  /** Whether the finding blocks acceptance; absent in older verdicts (see findingBlocks). */
  blocking: z.boolean().optional(),
  severity: Severity.optional(),
});
export const Finding = StoredFinding.extend({ severity: Severity });
const StoredObservation = StoredFinding.omit({ kind: true, blocking: true });
export const StoredVerdict = z.strictObject({
  criteria: z.array(Criterion),
  findings: z.array(StoredFinding).default(() => []),
  observations: z.array(StoredObservation).optional(),
  /** Text for the body of the landing commit; see landingNoteError. */
  landing_note: z.string().optional(),
});
export const Verdict = StoredVerdict.extend({
  findings: z.array(Finding).default(() => []),
  observations: z.array(StoredObservation.extend({ severity: z.literal("minor") })).optional(),
});
export const ReviewOcr = z.strictObject({
  ran: z.boolean(),
  remarks: z.number().int().min(0).max(0xffff_ffff).optional(),
  secs: z.number().min(0).max(0xffff_ffff),
  reason: z.string().max(256).optional(),
});
export type ReviewOcr = z.infer<typeof ReviewOcr>;
/** The Runner binds the file's verdict to the assigned build. */
export const ReviewEnd = z.strictObject({
  candidate: z.string(),
  base_sha: z.string(),
  head_sha: z.string(),
  verdict: Verdict,
  ocr: ReviewOcr.optional(),
});

export type Criterion = z.infer<typeof Criterion>;
export type Finding = z.infer<typeof Finding>;
export type Verdict = z.infer<typeof Verdict>;

/** Read a verdict from storage, including records written before observations. */
export function storedVerdict(raw: string | null): z.infer<typeof StoredVerdict> | null {
  if (raw === null) return null;
  try {
    const parsed = StoredVerdict.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
export type ReviewEnd = z.infer<typeof ReviewEnd>;

/** Critical findings always block. A minor finding can request a fix or be an observation. */
export const findingBlocks = (f: Finding): boolean =>
  f.severity !== "minor" || f.blocking !== false;

export const findingText = (f: { path: string; line: number; text: string }): string =>
  `${f.path}:${f.line} ${f.text}`;

/** The most characters of a criterion's reason in a verdict. */
export const REASON_MAX = 2000;

/** The most characters of a verdict's landing note. */
export const LANDING_NOTE_MAX = 1000;

const ATTRIBUTION = ["co-authored-by:", "generated with ", "🤖 generated with"];
const TRAILER = /^(?:ticket:|fixes\s+#|refs\s+#)/i;

/**
 * Why `note` cannot go into the body of a landing commit; undefined if it can. The note is
 * data: plain text of bounded length with no co-author or generated-with line and no line
 * that reads as the Ticket, Fixes or Refs line.
 */
export function landingNoteError(note: string): string | undefined {
  if (note.trim() === "" || [...note].length > LANDING_NOTE_MAX || /[\0\r]/.test(note)) {
    return `A landing note is text of at most ${LANDING_NOTE_MAX} characters without carriage returns.`;
  }
  for (const l of note.split("\n")) {
    const t = l.trimStart().toLowerCase();
    if (ATTRIBUTION.some((a) => t.startsWith(a)) || TRAILER.test(t)) {
      return "A landing note has no co-author, generated-with, Ticket, Fixes or Refs line.";
    }
  }
  return undefined;
}

const bounded = (s: string, max: number) =>
  s.trim() !== "" && [...s].length <= max && !s.includes("\0");

/** A reviewer cannot decide preservation when the full base diff is missing. */
export function conflictVerdictError(v: Verdict, e: ConflictEvidence): string | undefined {
  const decided = v.criteria.some((c) => c.id === PRESERVE_BASE_ID && c.outcome !== "cannot_check");
  return requiresPerson(e) && decided
    ? "The full base diff is unavailable. A person must check preservation."
    : undefined;
}

const repoPath = (p: string) =>
  bounded(p, 240) &&
  !/[\p{Cc}\\:]/u.test(p) &&
  p.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/** Why `v` is not one verdict on each `assigned` criterion; undefined if it is. */
export function verdictError(v: Verdict, assigned: Iterable<string>): string | undefined {
  const missing = new Set(assigned);
  for (const c of v.criteria) {
    if (!missing.delete(c.id)) return "A criterion is unknown or appears twice in the verdict.";
    if (
      (c.reason !== null && !bounded(c.reason, REASON_MAX)) ||
      (c.outcome === "not_met" && c.reason === null)
    ) {
      return `Criterion ${c.id} needs a reason of at most ${REASON_MAX} characters.`;
    }
  }
  if (missing.size > 0) return "Give a verdict on every criterion.";
  if (v.findings.length + (v.observations?.length ?? 0) > 20)
    return "A verdict has at most 20 findings.";
  if (v.landing_note !== undefined) {
    const bad = landingNoteError(v.landing_note);
    if (bad !== undefined) return bad;
  }
  for (const f of [...v.findings, ...(v.observations ?? [])]) {
    if (!repoPath(f.path) || f.line === 0 || !bounded(f.text, 500)) {
      return "A finding needs a repository-relative path, positive line and text.";
    }
  }
  // The size of the JSON Rust writes: fields in order, an absent reason as null.
  const wire = {
    criteria: v.criteria.map(({ id, outcome, reason }) => ({ id, outcome, reason })),
    findings: v.findings,
    ...(v.observations === undefined ? {} : { observations: v.observations }),
    ...(v.landing_note === undefined ? {} : { landing_note: v.landing_note }),
  };
  if (jsonBytes(wire) > VERDICT_BYTES)
    return `A verdict is at most ${VERDICT_BYTES} bytes of JSON.`;
  return undefined;
}
