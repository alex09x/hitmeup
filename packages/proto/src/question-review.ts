/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The reviewer's answers to a question round of a planner Run: per question
// either an answer (option from 1, one line of why) or a hand-off to a
// person (why). Exported as the `questionReview` namespace.

import { z } from "zod";
import type { Question } from "./shape.ts";
import { SHAPE_BYTES, TEXT_MAX } from "./shape-limits.ts";

const number = z.number().int();

export const QuestionReviewEntry = z.discriminatedUnion("kind", [
  z.strictObject({
    /** The question, starting at 1. */
    question: number,
    kind: z.literal("answer"),
    /** The chosen option, starting at 1. */
    option: number,
    why: z.string(),
  }),
  z.strictObject({ question: number, kind: z.literal("person"), why: z.string() }),
]);
export type QuestionReviewEntry = z.infer<typeof QuestionReviewEntry>;

export const QuestionReviewResultShape = z.strictObject({
  answers: z.array(QuestionReviewEntry),
});
export type QuestionReviewResult = z.infer<typeof QuestionReviewResultShape>;

const validText = (s: string, max: number) =>
  s.trim() !== "" && [...s].length <= max && !s.includes("\0");

/** The first rule `r` breaks against the round's `questions`; undefined if none. */
export function questionReviewError(
  r: QuestionReviewResult,
  questions: readonly Question[],
): string | undefined {
  if (new TextEncoder().encode(JSON.stringify(r)).length > SHAPE_BYTES)
    return "The question review result is too large.";
  const seen = new Set<number>();
  for (const e of r.answers) {
    const q = questions[e.question - 1];
    if (q === undefined || seen.has(e.question))
      return `Invalid or repeated question: ${e.question}.`;
    seen.add(e.question);
    if (e.kind === "answer" && (e.option < 1 || e.option > q.options.length))
      return `Invalid option for question ${e.question}: ${e.option}.`;
    if (!validText(e.why, TEXT_MAX)) return "Give a reason of one to 16000 characters.";
  }
  const missing = questions.flatMap((_, i) => (seen.has(i + 1) ? [] : [String(i + 1)]));
  return missing.length > 0 ? `Answer missing for questions ${missing.join(", ")}.` : undefined;
}

/** The result checked against the round's questions, as a zod schema. */
export function questionReviewResult(questions: readonly Question[]) {
  return QuestionReviewResultShape.superRefine((r, ctx) => {
    const error = questionReviewError(r, questions);
    if (error) ctx.addIssue({ code: "custom", message: error });
  });
}

/** One answer a person gave to a question the reviewer handed over. */
export type PersonChoice = { question: number; option: number };

export type MergedAnswers = {
  /** The option chosen per question, from 1, in question order; 0 while open. */
  choices: number[];
  /** The questions, from 1, still left for a person. */
  open: number[];
};

/**
 * Reviewer answers plus person answers as the choices of `resolveAnswer`.
 * `review` must already pass `questionReviewError`. A person may answer
 * only questions handed to a person, each once.
 */
export function mergeAnswers(
  questions: readonly Question[],
  review: QuestionReviewResult,
  person: readonly PersonChoice[] = [],
): MergedAnswers | string {
  const choices = questions.map(() => 0);
  const handed = new Set<number>();
  for (const e of review.answers) {
    if (e.kind === "answer") choices[e.question - 1] = e.option;
    else handed.add(e.question);
  }
  for (const p of person) {
    const q = questions[p.question - 1];
    if (q === undefined || !handed.has(p.question) || choices[p.question - 1] !== 0)
      return `Invalid or repeated choice for question ${p.question}.`;
    if (!Number.isInteger(p.option) || p.option < 1 || p.option > q.options.length)
      return `Invalid choice for question ${p.question}: ${p.option}.`;
    choices[p.question - 1] = p.option;
  }
  const open = choices.flatMap((n, i) => (n === 0 ? [i + 1] : []));
  return { choices, open };
}
