/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The outcome of a review verdict: a criterion that is not met decides, even
// beside criteria that cannot be checked; cannot_check needs none not met.

import { expect, test } from "bun:test";
import type { review } from "@hitmeup/proto";
import type { Ticket } from "@hitmeup/store/src/project/work.ts";
import type { Run } from "@hitmeup/store/src/project/work-runs.ts";
import { reviewSummary } from "../src/work/runs-core.ts";

const ticket = {
  criteria: JSON.stringify([{ id: "c1" }, { id: "c2" }, { id: "c3" }]),
} as unknown as Ticket;
const build = { facts: null } as unknown as Run;

type Outcome = "met" | "not_met" | "cannot_check";
const verdict = (...o: Outcome[]): review.Verdict => ({
  criteria: o.map((outcome, i) => ({
    id: `c${i + 1}`,
    outcome,
    reason: outcome === "met" ? null : "why",
  })),
  findings: [],
});

test("not met beside cannot check is not_met, and the counts stay", () => {
  const [text, outcome] = reviewSummary(ticket, build, verdict("met", "not_met", "cannot_check"));
  expect(outcome).toBe("not_met");
  expect(text).toStartWith("Review verdict. 1 met, 1 not met, 1 cannot check (c2 not met).");
});

test("only met and cannot check is cannot_check", () => {
  const [text, outcome] = reviewSummary(ticket, build, verdict("met", "cannot_check", "met"));
  expect(outcome).toBe("cannot_check");
  expect(text).toStartWith("Review verdict. 2 met, 0 not met, 1 cannot check.");
});

test("critical findings always return and minor findings may request a fix", () => {
  const at = { path: "a.ts", line: 1 };
  const withFindings = (...findings: review.Finding[]) => ({
    ...verdict("met", "met", "met"),
    findings,
  });
  const minor = { ...at, text: "Rare race", severity: "minor" as const, blocking: false };
  const tip = { ...at, text: "Rename", severity: "minor" as const, blocking: false };
  const crash = { ...at, text: "Crash on save", severity: "critical" as const, blocking: false };
  expect(reviewSummary(ticket, build, withFindings(minor, tip))[1]).toBe("met");
  expect(reviewSummary(ticket, build, withFindings(minor, crash))[1]).toBe("not_met");
  expect(reviewSummary(ticket, build, withFindings({ ...tip, blocking: true }))[1]).toBe("not_met");
  // A nonblocking finding does not hide what is not met or cannot be checked.
  const unmet = { ...verdict("met", "not_met", "met"), findings: [minor] };
  expect(reviewSummary(ticket, build, unmet)[1]).toBe("not_met");
  const unknown = { ...verdict("met", "cannot_check", "met"), findings: [minor] };
  expect(reviewSummary(ticket, build, unknown)[1]).toBe("cannot_check");
});

test("all met is met and any not met without cannot check is not_met", () => {
  expect(reviewSummary(ticket, build, verdict("met", "met", "met"))[1]).toBe("met");
  expect(reviewSummary(ticket, build, verdict("met", "not_met", "met"))[1]).toBe("not_met");
});
