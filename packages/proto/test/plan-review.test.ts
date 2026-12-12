/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { expect, test } from "bun:test";
import { planReview } from "../src/index.ts";

test("plan review results enforce their rules", () => {
  const question = { text: "Choose?", options: ["One", "Two"], recommended: 1, why: "Best" };
  for (const result of [
    { kind: "approve", why: "Complete" },
    { kind: "return", remarks: "Missing a criterion" },
    { kind: "person", question },
  ])
    expect(planReview.PlanReviewResult.safeParse(result).success).toBe(true);
  for (const q of [
    { ...question, options: ["One"] },
    { ...question, options: Array(6).fill("Option") },
    { ...question, recommended: 0 },
    { ...question, recommended: 3 },
    { ...question, why: "" },
    { ...question, extra: true },
    { ...question, text: "x".repeat(241) },
  ])
    expect(planReview.PlanReviewResult.safeParse({ kind: "person", question: q }).success).toBe(
      false,
    );
  expect(
    planReview.PlanReviewResult.safeParse({ kind: "approve", why: "x".repeat(16001) }).success,
  ).toBe(false);
  expect(
    planReview.PlanReviewResult.safeParse({ kind: "approve", why: "ok", extra: true }).success,
  ).toBe(false);
  expect(
    planReview.PlanReviewResult.safeParse({ kind: "approve", why: "x".repeat(1600001) }).success,
  ).toBe(false);
});

test("an approve result takes a notes list of non-empty notes on plan entries", () => {
  const ok = {
    kind: "approve",
    why: "Complete",
    notes: [{ ticket: 2, note: "Split criterion 1." }],
  };
  expect(planReview.PlanReviewResult.safeParse(ok).success).toBe(true);
  const empty = { ...ok, notes: [{ ticket: 2, note: "  " }] };
  expect(planReview.PlanReviewResult.safeParse(empty).success).toBe(false);
  const zero = { ...ok, notes: [{ ticket: 0, note: "x" }] };
  expect(planReview.PlanReviewResult.safeParse(zero).success).toBe(false);
});

test("an approve result takes amendments that drop blocked_by entries", () => {
  const ok = { kind: "approve", why: "Complete", unblock: [{ ticket: 3, blocked_by: [2] }] };
  expect(planReview.PlanReviewResult.safeParse(ok).success).toBe(true);
  const both = {
    ...ok,
    notes: [{ ticket: 1, note: "x" }],
    unblock: [{ ticket: 2, blocked_by: [1] }],
  };
  expect(planReview.PlanReviewResult.safeParse(both).success).toBe(true);
  const none = { kind: "approve", why: "Complete" };
  expect(planReview.PlanReviewResult.safeParse(none).success).toBe(true);
  const zero = { ...ok, unblock: [{ ticket: 0, blocked_by: [1] }] };
  expect(planReview.PlanReviewResult.safeParse(zero).success).toBe(false);
  const empty = { ...ok, unblock: [{ ticket: 2, blocked_by: [] }] };
  expect(planReview.PlanReviewResult.safeParse(empty).success).toBe(false);
  const low = { ...ok, unblock: [{ ticket: 2, blocked_by: [0] }] };
  expect(planReview.PlanReviewResult.safeParse(low).success).toBe(false);
  const many = {
    ...ok,
    unblock: Array.from({ length: 13 }, () => ({ ticket: 2, blocked_by: [1] })),
  };
  expect(planReview.PlanReviewResult.safeParse(many).success).toBe(false);
  const long = {
    ...ok,
    unblock: [{ ticket: 2, blocked_by: Array.from({ length: 13 }, (_, i) => i + 1) }],
  };
  expect(planReview.PlanReviewResult.safeParse(long).success).toBe(false);
});

test("an approve result takes merge groups of two or more distinct plan entries", () => {
  const ok = {
    kind: "approve",
    why: "Complete",
    merge: [{ tickets: [2, 3] }, { tickets: [4, 5, 6] }],
  };
  expect(planReview.PlanReviewResult.safeParse(ok).success).toBe(true);
  const all = {
    ...ok,
    notes: [{ ticket: 1, note: "x" }],
    unblock: [{ ticket: 3, blocked_by: [1] }],
  };
  expect(planReview.PlanReviewResult.safeParse(all).success).toBe(true);
  for (const merge of [
    [{ tickets: [2] }],
    [{ tickets: [] }],
    [{ tickets: [0, 1] }],
    [{ tickets: [2, 2] }],
    [{ tickets: [1, 2] }, { tickets: [2, 3] }],
    [{ tickets: [1, 2], extra: true }],
    [{ tickets: [1, 1.5] }],
    Array.from({ length: 13 }, (_, i) => ({ tickets: [2 * i + 1, 2 * i + 2] })),
    [{ tickets: Array.from({ length: 13 }, (_, i) => i + 1) }],
  ])
    expect(planReview.PlanReviewResult.safeParse({ ...ok, merge }).success).toBe(false);
  const twice = planReview.PlanReviewResult.safeParse({ ...ok, merge: [{ tickets: [3, 3] }] });
  expect(twice.error?.issues[0]?.message).toContain("entry 3 twice");
});
