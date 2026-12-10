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
import { questionReview, type shape } from "../src/index.ts";

const questions: shape.Question[] = [
  { text: "One?", options: ["a", "b"], recommended: 1 },
  { text: "Two?", options: ["a", "b", "c"], recommended: 2 },
  { text: "Three?", options: ["a", "b"], recommended: 1 },
];
const ans = (question: number, option: number) => ({
  question,
  kind: "answer" as const,
  option,
  why: "Follows the rules",
});
const person = (question: number) => ({ question, kind: "person" as const, why: "Real choice" });
const schema = questionReview.questionReviewResult(questions);
const ok = (answers: unknown[]) => schema.safeParse({ answers }).success;

test("a complete result is valid", () => {
  expect(ok([ans(1, 2), ans(2, 3), ans(3, 1)])).toBe(true);
  expect(ok([ans(3, 1), person(1), person(2)])).toBe(true);
});

test("invalid results are rejected", () => {
  expect(ok([ans(1, 1), ans(2, 1)])).toBe(false);
  expect(ok([ans(1, 1), ans(1, 2), ans(2, 1), ans(3, 1)])).toBe(false);
  expect(ok([ans(1, 1), ans(2, 1), ans(3, 1), ans(4, 1)])).toBe(false);
  expect(ok([ans(1, 3), ans(2, 1), ans(3, 1)])).toBe(false);
  expect(ok([ans(1, 0), ans(2, 1), ans(3, 1)])).toBe(false);
  expect(ok([{ ...ans(1, 1), why: "  " }, ans(2, 1), ans(3, 1)])).toBe(false);
  expect(ok([{ ...person(1), why: "x".repeat(16_001) }, ans(2, 1), ans(3, 1)])).toBe(false);
  expect(ok([{ ...ans(1, 1), extra: 1 }, ans(2, 1), ans(3, 1)])).toBe(false);
  const top = { answers: [ans(1, 1), ans(2, 1), ans(3, 1)], extra: 1 };
  expect(schema.safeParse(top).success).toBe(false);
});

test("an oversized result is rejected", () => {
  const n = 120;
  const many = Array.from({ length: n }, () => questions[0] as shape.Question);
  const huge = {
    answers: Array.from({ length: n }, (_, i) => ({ ...ans(i + 1, 1), why: "x".repeat(16_000) })),
  };
  expect(questionReview.questionReviewError(huge, many)).toBe(
    "The question review result is too large.",
  );
  const fine = { answers: [ans(1, 1), ans(2, 1), ans(3, 1)] };
  expect(questionReview.questionReviewError(fine, questions)).toBeUndefined();
});

test("merge gives choices in question order and the open questions", () => {
  const review = { answers: [ans(3, 2), person(1), person(2)] };
  expect(questionReview.mergeAnswers(questions, review)).toEqual({
    choices: [0, 0, 2],
    open: [1, 2],
  });
  expect(
    questionReview.mergeAnswers(questions, review, [
      { question: 2, option: 3 },
      { question: 1, option: 1 },
    ]),
  ).toEqual({ choices: [1, 3, 2], open: [] });
  expect(questionReview.mergeAnswers(questions, review, [{ question: 2, option: 3 }])).toEqual({
    choices: [0, 3, 2],
    open: [1],
  });
});

test("merge rejects person answers outside the open questions", () => {
  const review = { answers: [ans(3, 2), person(1), person(2)] };
  for (const p of [
    [{ question: 3, option: 1 }],
    [{ question: 4, option: 1 }],
    [{ question: 1, option: 3 }],
    [{ question: 1, option: 1.5 }],
    [{ question: 1, option: Number.NaN }],
    [
      { question: 1, option: 1 },
      { question: 1, option: 2 },
    ],
  ])
    expect(typeof questionReview.mergeAnswers(questions, review, p)).toBe("string");
});
