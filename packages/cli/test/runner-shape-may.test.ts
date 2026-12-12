/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Coordinator's prompt and result check follow the hand-off's
// `shape.may_ask`, `shape.may_end_covered`, `shape.feedback` and
// `shape.previous_refusal`; a missing flag is the old behaviour.

import { expect, test } from "bun:test";
import { shapeWords } from "../src/runner-purpose.ts";
import { NO_QUESTIONS, parseResult, shapePrompt } from "../src/runner-shape.ts";
import { ValidationFailure } from "../src/runner-validation.ts";

const QUESTIONS = '"kind":"questions"';
const ANSWER = '"kind":"answer"';
const questions = JSON.stringify({
  kind: "questions",
  questions: [{ text: "Which?", options: ["A", "B"], recommended: 1 }],
});
const answer = JSON.stringify({ kind: "answer", text: "Other work covers it." });

/** The public text of the refusal parseResult gives `raw` for hand-off `h`. */
function refusal(h: unknown, raw: string): string {
  try {
    parseResult(h, raw);
  } catch (e) {
    if (e instanceof ValidationFailure) return e.publicText;
    throw e;
  }
  throw new Error("accepted");
}

const words = (shape: Record<string, unknown>) =>
  shapeWords({ shape, run: { purpose: "shape" } }, "d", "r", "web", "/tmp/none");

test("c1: with may_ask false the prompt has no questions form and no instruction to ask", () => {
  const p = words({ may_ask: false });
  expect(p).not.toContain(QUESTIONS);
  expect(p).not.toContain("Inspect the repository before asking");
  expect(p).not.toContain("six questions");
  expect(p).toContain("No questions are possible");
  expect(p).toContain("Put every unknown into assumptions");
});

test("c2: with may_ask true or absent the prompt keeps the questions form and the one-round rule", () => {
  for (const shape of [{ may_ask: true }, {}]) {
    const p = words(shape);
    expect(p).toContain(QUESTIONS);
    expect(p).toContain("Inspect the repository before asking. Ask one round at most, up to six");
    expect(p).not.toContain("No questions are possible");
  }
  expect(shapePrompt("d", "r", '"web"')).toContain(QUESTIONS);
});

test("c4: the lead's findings are the main input, and the answer form needs may_end_covered", () => {
  const p = words({ may_ask: false, feedback: "The page has no heading", may_end_covered: true });
  expect(p).toContain("main input");
  expect(p).toContain("<findings>\nThe page has no heading\n</findings>");
  expect(p.indexOf("The page has no heading")).toBeLessThan(p.indexOf("Write one JSON object"));
  expect(p).toContain(ANSWER);
  expect(words({ feedback: "x", may_end_covered: false })).not.toContain(ANSWER);
  expect(words({ feedback: "x" })).not.toContain(ANSWER);
  expect(words({ may_end_covered: false })).not.toContain("main input");
});

test("the previous refusal is stated as a refusal of the last attempt not to repeat", () => {
  const p = words({ previous_refusal: "No way." });
  expect(p).toContain('Your last attempt was refused: "No way."; do not repeat it.');
  expect(words({})).not.toContain("Your last attempt was refused");
});

test("c4: parseResult refuses questions when may_ask is false and takes them otherwise", () => {
  expect(refusal({ shape: { may_ask: false } }, questions)).toBe(NO_QUESTIONS);
  for (const h of [{ shape: { may_ask: true } }, { shape: {} }, {}])
    expect(parseResult(h, questions)[0].kind).toBe("questions");
});

test("c4: parseResult takes an answer only for an ask Request or when may_end_covered is set", () => {
  expect(parseResult({ shape: { may_end_covered: true } }, answer)[0]).toEqual({
    kind: "answer",
    text: "Other work covers it.",
  });
  for (const h of [{ shape: { may_end_covered: false } }, { shape: {} }, {}])
    expect(refusal(h, answer)).toContain("Only a Request that came from another project");
});

test("c5: an ask Request that must be planned keeps its prompt", () => {
  const p = words({});
  const ask = shapeWords(
    { shape: {}, ask: { direction: "in", must_plan: true } },
    "d",
    "r",
    "web",
    "/tmp/none",
  );
  expect(ask).toContain("the other project ordered the work");
  expect(ask).toContain("Do not ask questions and do not answer without work");
  expect(ask).toContain(QUESTIONS);
  expect(p).not.toContain("the other project ordered the work");
});
