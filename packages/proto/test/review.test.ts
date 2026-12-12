/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Review verdicts and conflict evidence, as the Rust module tests check
// them (review.rs).

import { describe, expect, test } from "bun:test";
import { review } from "../src/index.ts";

const {
  boundedEvidence,
  CONFLICT_EVIDENCE_BYTES,
  conflictVerdictError,
  evidenceCovers,
  PRESERVE_BASE_ID,
  requiresPerson,
  Verdict,
  verdictError,
} = review;

describe("review", () => {
  test("review end accepts bounded OCR results and older reports", () => {
    const end = { candidate: "c", base_sha: "base", head_sha: "head", verdict: { criteria: [] } };
    const accepts = (ocr: unknown) => review.ReviewEnd.safeParse({ ...end, ocr }).success;
    expect(review.ReviewEnd.safeParse(end).success).toBe(true);
    for (const ocr of [
      { ran: true, remarks: 0, secs: 1.5 },
      { ran: false, secs: 1, reason: "failed with exit code 1" },
      { ran: false, secs: 600, reason: "timed out" },
      { ran: false, secs: 0, reason: "not configured" },
      { ran: false, secs: 1, reason: "output too large" },
    ])
      expect(accepts(ocr)).toBe(true);
    for (const ocr of [
      { ran: true, secs: 0, extra: true },
      { ran: true, secs: -1 },
      { ran: true, secs: 0x1_0000_0000 },
      { ran: true, secs: 0, remarks: -1 },
      { ran: true, secs: 0, remarks: 1.5 },
      { ran: true, secs: 0, remarks: 0x1_0000_0000 },
      { ran: false, secs: 0, reason: "x".repeat(257) },
    ])
      expect(accepts(ocr)).toBe(false);
    expect(accepts({ ran: false, secs: 0, reason: "x".repeat(256) })).toBe(true);
  });
  test("the wire budget counts paths and labels with the diff", () => {
    const base = "a".repeat(40);
    const evidence = (n: number) => [{ base, paths: ["notes/TEAM.md"], diff: "x".repeat(n) }];
    const overhead = JSON.stringify(evidence(0)).length;
    const fits = boundedEvidence(evidence(CONFLICT_EVIDENCE_BYTES - overhead));
    expect(requiresPerson(fits)).toBe(false);
    const unavailable = boundedEvidence(evidence(CONFLICT_EVIDENCE_BYTES - overhead + 1));
    expect(unavailable).toBeNull();
    expect(requiresPerson(unavailable)).toBe(true);
    expect(evidenceCovers(unavailable, fits)).toBe(true);
    expect(evidenceCovers(fits, unavailable)).toBe(false);
    expect(boundedEvidence([{ base, paths: ["../x"], diff: "" }])).toBeNull();
    expect(boundedEvidence([])).toEqual([]);
  });

  test("a reviewer cannot decide missing evidence", () => {
    const verdict = (outcome: review.Outcome) =>
      Verdict.parse({ criteria: [{ id: PRESERVE_BASE_ID, outcome, reason: "r" }] });
    expect(conflictVerdictError(verdict("met"), null)).toBeDefined();
    expect(conflictVerdictError(verdict("not_met"), null)).toBeDefined();
    expect(conflictVerdictError(verdict("cannot_check"), null)).toBeUndefined();
    expect(conflictVerdictError(verdict("met"), [])).toBeUndefined();
  });

  test("a landing note is optional, bounded and free of attribution lines", () => {
    const v = (landing_note?: string) =>
      Verdict.parse({ criteria: [{ id: "c1", outcome: "met" }], landing_note });
    expect(verdictError(v(), ["c1"])).toBeUndefined();
    expect(verdictError(v("Reword the title.\nSecond line."), ["c1"])).toBeUndefined();
    expect(verdictError(v("x".repeat(review.LANDING_NOTE_MAX)), ["c1"])).toBeUndefined();
    expect(verdictError(v("x".repeat(review.LANDING_NOTE_MAX + 1)), ["c1"])).toBeDefined();
    for (const bad of [
      "",
      " \n",
      "a\r\nb",
      "a\0b",
      "a\nCo-Authored-By: A <a@b.example>",
      "  generated with a tool",
      "🤖 Generated with a tool",
      "Ticket: web#2",
      "fixes #3",
      "Refs #4",
    ])
      expect(verdictError(v(bad), ["c1"])).toBeDefined();
    // Old verdicts without the field parse as before, and extra fields stay refused.
    expect(Verdict.safeParse({ criteria: [] }).success).toBe(true);
    expect(Verdict.safeParse({ criteria: [], note: "x" }).success).toBe(false);
  });

  test("a reason of 2000 characters passes and a longer one is refused with the limit", () => {
    const v = (reason: string) =>
      Verdict.parse({ criteria: [{ id: "c1", outcome: "not_met", reason }], findings: [] });
    expect(review.REASON_MAX).toBe(2000);
    expect(verdictError(v("x".repeat(2000)), ["c1"])).toBeUndefined();
    expect(verdictError(v("x".repeat(2001)), ["c1"])).toBe(
      "Criterion c1 needs a reason of at most 2000 characters.",
    );
    // The other rules and the total size stay.
    expect(verdictError(v(" "), ["c1"])).toBeDefined();
    const many = Verdict.parse({
      criteria: Array.from({ length: 100 }, (_, i) => ({
        id: `c${i}`,
        outcome: "not_met",
        reason: "x".repeat(2000),
      })),
      findings: [],
    });
    const ids = many.criteria.map((c) => c.id);
    expect(verdictError(many, ids)).toBe(
      `A verdict is at most ${review.VERDICT_BYTES} bytes of JSON.`,
    );
  });

  test("a verdict covers the criteria once and points inside the repository", () => {
    const c1 = { id: "c1", outcome: "not_met" as const, reason: "No heading" };
    const finding = { path: "src/index.html", line: 1, text: "Add a heading" };
    const v = (criteria: unknown[], findings: unknown[] = [finding]) =>
      Verdict.parse({ criteria, findings });
    expect(verdictError(v([c1]), ["c1"])).toBeUndefined();
    expect(verdictError(v([c1]), ["c1", "c2"])).toBeDefined();
    expect(verdictError(v([c1, c1]), ["c1"])).toBeDefined();
    expect(verdictError(v([c1], [{ ...finding, path: "../index.html" }]), ["c1"])).toBeDefined();
    expect(verdictError(v([c1], [{ ...finding, path: "C:x" }]), ["c1"])).toBeDefined();
    expect(verdictError(v([{ ...c1, reason: null }]), ["c1"])).toBeDefined();
    expect(verdictError(v([c1], [{ ...finding, line: 0 }]), ["c1"])).toBeDefined();
    expect(Verdict.safeParse({ criteria: [], extra: 1 }).success).toBe(false);
    expect(review.outcomeLabel("cannot_check")).toBe("cannot check");
  });

  test("each finding says whether it blocks; one without the flag reads as before", () => {
    const at = { path: "src/a.ts", line: 3 };
    const v = Verdict.parse({
      criteria: [{ id: "c1", outcome: "met" }],
      findings: [
        { ...at, text: "Crash on save", kind: "defect", blocking: true },
        { ...at, text: "Race on a rare retry", kind: "defect", blocking: false },
        { ...at, text: "Rename for clarity", blocking: false },
        { ...at, text: "Old typed finding", kind: "test" },
        { ...at, text: "Old plain finding" },
      ],
      observations: [{ ...at, line: 4, text: "Old observation" }],
    });
    expect(verdictError(v, ["c1"])).toBeUndefined();
    expect(v.findings.map(review.findingBlocks)).toEqual([true, false, false, true, false]);
    // Nonblocking findings and observations become follow-ups; unflagged findings do not.
    expect(review.followUps(v)).toEqual([
      "src/a.ts:3 Race on a rare retry",
      "src/a.ts:3 Rename for clarity",
      "src/a.ts:4 Old observation",
    ]);
    // A stored verdict from before the flag reads the same way.
    const old = review.storedVerdict(
      JSON.stringify({ criteria: [{ id: "c1", outcome: "met", reason: null }], findings: [] }),
    );
    expect(old === null ? null : review.followUps(old)).toEqual([]);
    for (const bad of [
      { ...at, text: "x", blocking: "no" },
      { ...at, text: "x", blocking: null },
    ])
      expect(Verdict.safeParse({ criteria: [], findings: [bad] }).success).toBe(false);
    // Observations stay nonblocking: they carry no flag.
    const flagged = { criteria: [], observations: [{ ...at, text: "x", blocking: true }] };
    expect(Verdict.safeParse(flagged).success).toBe(false);
  });
});
