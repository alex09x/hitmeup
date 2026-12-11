/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The plan review Run that reads a question round: the prompt, and the three
// results a fake reviewer agent can leave (valid, mixed, invalid).

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "../src/runner-build.ts";
import { RunnerConfig } from "../src/runner-config.ts";
import { Job } from "../src/runner-job.ts";
import { questionReviewPrompt } from "../src/runner-question-review.ts";
import { agent } from "./runner-support.ts";

const RUN = "01HZZZZZZZZZZZZZZZZZZZZZZY";
const dir = mkdtempSync(join(tmpdir(), "hmu-question-review-"));

const handoff = {
  run: { id: RUN, fence: 2, purpose: "plan_review", input: "questions", round: 1, spec_rev: 0 },
  request: {
    name: "web#9",
    code: "web#9",
    title: "Add a team page",
    text: "Add a page that lists the team members of Acme. Keep the plain files.",
    spec: null,
  },
  shape: {
    round: 1,
    questions: [
      { text: "Which page?", options: ["Home", "Team"], recommended: 2 },
      { text: "Which store?", options: ["SQLite file", "Postgres"], recommended: 1 },
    ],
    answers: [{ question: "Earlier?", answer: "Yes" }],
    plan: null,
  },
  decisions: [{ op: "plan_decided", by: "Dana", note: "Use the plain layout.", at: 1 }],
  rules: { text: "Never touch the billing module.", entries: [] },
};

const job = (script: string) =>
  new Job({
    cfg: RunnerConfig.parse({ agent_id: "A1", prompt: "stdin" }),
    state: dir,
    addr: "shop/reviewer",
    handoff,
    argv: [agent(dir, `fake-${Math.random().toString(36).slice(2)}`, script)],
    managed: false,
    cancel: new Promise<string>(() => {}),
  });

const says = (json: string) => `cat > /dev/null\nprintf '%s' '${json}' > "$HMU_PLAN_REVIEW_RESULT"`;

describe("the prompt of a question review", () => {
  const p = questionReviewPrompt(handoff, "/r/question-review.json");

  test("it holds the Request text, the answers so far, the questions and their options", () => {
    expect(p).toContain("Keep the plain files.");
    expect(p).toContain("Earlier?");
    expect(p).toContain("Question 2: Which store?");
    expect(p).toContain("2. Postgres");
  });

  test("it holds the project's rules and the earlier decisions", () => {
    expect(p).toContain("Never touch the billing module.");
    expect(p).toContain("Use the plain layout.");
  });

  test("it names the result file, both entry forms and when to hand over", () => {
    expect(p).toContain("/r/question-review.json");
    expect(p).toContain('"kind":"answer"');
    expect(p).toContain('"kind":"person"');
    expect(p).toContain("only when the choice is real");
  });
});

describe("the end of a question review Run", () => {
  const answer = (q: number, option: number) =>
    `{"question":${q},"kind":"answer","option":${option},"why":"The text says so."}`;
  const person = (q: number) => `{"question":${q},"kind":"person","why":"A real choice."}`;

  test("a valid result answering every question", async () => {
    const [end] = await build(job(says(`{"answers":[${answer(1, 2)},${answer(2, 1)}]}`)));
    expect(end.failed).toBeUndefined();
    expect(end.question_review).toMatchObject({
      answers: [
        { question: 1, kind: "answer", option: 2 },
        { question: 2, kind: "answer", option: 1 },
      ],
    });
  });

  test("a mixed result: one answered, one handed to a person", async () => {
    const [end] = await build(job(says(`{"answers":[${answer(1, 2)},${person(2)}]}`)));
    expect(end.failed).toBeUndefined();
    expect(end.question_review).toMatchObject({
      answers: [
        { question: 1, kind: "answer" },
        { question: 2, kind: "person", why: "A real choice." },
      ],
    });
  });

  test("an invalid result ends the Run as failed", async () => {
    for (const bad of [
      "this is not json",
      `{"answers":[${answer(1, 2)}]}`,
      `{"answers":[${answer(1, 2)},${answer(1, 1)}]}`,
      `{"answers":[${answer(1, 3)},${person(2)}]}`,
      `{"answers":[${answer(1, 2)},{"question":2,"kind":"person","why":"  "}]}`,
      `{"answers":[${answer(1, 2)},${person(2)}],"extra":1}`,
    ]) {
      const [end] = await build(job(says(bad)));
      expect(end.question_review).toBeUndefined();
      expect(typeof end.failed).toBe("string");
    }
  });

  test("an agent that leaves no result, or fails, fails the Run", async () => {
    const [none] = await build(job("cat > /dev/null"));
    expect(none.question_review).toBeUndefined();
    expect(String(none.failed)).toContain("did not leave a readable result");
    const [bad] = await build(job("cat > /dev/null\nexit 7"));
    expect(typeof bad.failed).toBe("string");
  });
});
