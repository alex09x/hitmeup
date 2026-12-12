/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The result files of a plan review and of a question review (no Rust
// counterpart), read strictly: one JSON object in the required form, else a
// ValidationFailure whose public text names only the form. The Runs read them
// after their reviewer, and a kept Run reads them to tell whether its reviewer
// had already written a whole result (runner-plan-layout.ts).

import { planReview, questionReview, type shape } from "@hitmeup/proto";
import { at } from "./json.ts";
import { parseStrict, type StrictJsonError } from "./runner-strict-json.ts";
import { ValidationFailure } from "./runner-validation.ts";

/** The bound of a plan review or question review result file. */
export const RESULT_BYTES = 64 * 1024;

/** The result file of a plan review, and of a question review, in its scope. */
export const PLAN_REVIEW_RESULT = "plan-review.json";
export const QUESTION_REVIEW_RESULT = "question-review.json";

/** Whether hand-off `h` is a plan review Run that reads a question round. */
export const readsQuestions = (h: unknown): boolean => at(at(h, "run"), "input") === "questions";

/** The round's questions of hand-off `h`, numbered from 1 with their options and the planner's recommendation. */
export function questionsOf(h: unknown): shape.Question[] {
  const raw = at(at(h, "shape"), "questions");
  return Array.isArray(raw) ? (raw as shape.Question[]) : [];
}

/** `raw` as one JSON object; throws a ValidationFailure naming `what` when it is not one. */
function object(raw: string, what: string): object {
  let value: unknown;
  try {
    value = parseStrict(raw);
  } catch (e) {
    const j = e as StrictJsonError;
    throw new ValidationFailure(
      `Invalid reviewer JSON at line ${j.line}, column ${j.column}: ${j.kind} fault.`,
      j.message,
    );
  }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new ValidationFailure(`The ${what} result must be an object.`);
  return value;
}

/** The reviewer's result `raw` checked; throws a ValidationFailure. */
export function parsePlanReview(raw: string): planReview.PlanReviewResult {
  const typed = planReview.PlanReviewResult.safeParse(object(raw, "plan review"));
  if (!typed.success) {
    const why = typed.error.issues.map((i) => i.message).join("; ");
    throw new ValidationFailure(
      "The plan review result is not an approve, a return or a person call in the required form.",
      why,
    );
  }
  return typed.data;
}

/** The reviewer's result `raw` checked against `questions`; throws a ValidationFailure. */
export function parseQuestionReview(
  raw: string,
  questions: readonly shape.Question[],
): questionReview.QuestionReviewResult {
  const value = object(raw, "question review");
  const typed = questionReview.questionReviewResult(questions).safeParse(value);
  if (!typed.success) {
    const why = typed.error.issues.map((i) => i.message).join("; ");
    throw new ValidationFailure(
      "The question review result does not answer each question once in the required form.",
      why,
    );
  }
  return typed.data;
}
