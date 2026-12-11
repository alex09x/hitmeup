/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The question review over the API (no Rust counterpart): the plan review
// routes claim, renew and end a Run whose input is the planner's question
// round, with the auth, fence and key rules of the plan review; the Request
// shows who answered each question and why, and which are open for a person.

import { expect, test } from "bun:test";
import { workPlanReview } from "@hitmeup/store/src/project/work-plan-review.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, post, send } from "./board.ts";
import { family, reviewer } from "./review.ts";
import { allowed, runnerDevice, tokenOf, webProfile } from "./runs.ts";
import { ask, coordinatorDevice, finish, report } from "./shape.ts";
import { expectError } from "./support.ts";
import { type Json, ok, type Team, team } from "./team.ts";

const QUESTIONS = [
  { text: "Which page?", options: ["Home", "About"], recommended: 1 },
  { text: "Which database holds the pages?", options: ["SQLite file", "Postgres"], recommended: 1 },
];

async function setup() {
  const t = await team();
  const profile = await webProfile(t);
  const link = { github: "https://github.com/Acme/Shop", issues_intake: true, issues_auto: true };
  await ok(send(t, "PUT", t.alex, "/repos/web/link", link));
  const p = await coordinatorDevice(t, "planner", 3);
  await family(t, "planner", p.device_id, "first");
  void (await runnerDevice(t, "builder", 1));
  return {
    t,
    list: allowed(profile),
    planner: await tokenOf(t, p),
    other: await reviewer(t, "reviewer", 2, "second"),
    same: await reviewer(t, "twin", 5, "first"),
  };
}

/** A Request whose question round waits for the review: its code. */
async function round(s: Awaited<ReturnType<typeof setup>>): Promise<string> {
  const made = await ok(
    send(s.t, "POST", s.t.alex, "/repos/web/issues", {
      chat: "#ops",
      number: 5,
      title: "It is broken",
      text: "Fix it. Use the plain files, no server.",
      url: "https://github.com/acme/shop/issues/5",
      author: "acme",
    }),
  );
  const q = await ok(ask(s.t, s.planner, "shape", s.list));
  await ok(
    finish(s.t, s.planner, q, "questions", report({ kind: "questions", questions: QUESTIONS })),
  );
  return String(made.code);
}

const claim = (t: Team, who: string, key: string) =>
  post(t, who, "/plan-reviews/claim", { key, allowed: [] });

const end = (t: Team, who: string, h: Json, key: string, body: Json) => {
  const run = h.run as Json;
  return post(t, who, `/plan-reviews/${String(run.id)}/end`, { fence: run.fence, key, ...body });
};

const MIXED = {
  answers: [
    { question: 1, kind: "answer", option: 2, why: "The Request text names the page." },
    { question: 2, kind: "person", why: "The storage is a real choice." },
  ],
};
const ALL = {
  answers: [
    { question: 1, kind: "answer", option: 2, why: "The Request text names the page." },
    { question: 2, kind: "answer", option: 1, why: "The recommendation is sound." },
  ],
};

test("the claim of a question round carries the questions, the Request text and the rules", async () => {
  const s = await setup();
  await ok(send(s.t, "PUT", s.t.alex, "/rules", { base: 0, text: "No servers.", keys: [] }));
  const code = await round(s);
  const h = await ok(claim(s.t, s.other, "review"));
  const run = h.run as Json;
  expect([run.purpose, run.input]).toEqual(["plan_review", "questions"]);
  const shape = h.shape as Json;
  expect((shape.questions as Json[]).map((q) => q.text)).toEqual(QUESTIONS.map((q) => q.text));
  expect(shape.plan).toBeNull();
  expect((h.request as Json).code).toBe(code);
  expect(String((h.request as Json).text)).toContain("plain files");
  expect((h.rules as Json).text).toBe("No servers.");
  // The same claim again is the same Run.
  expect(((await ok(claim(s.t, s.other, "review"))).run as Json).id).toBe(run.id);
});

test("a mixed result: the Request shows who answered, with the why, and the open question", async () => {
  const s = await setup();
  const code = await round(s);
  const h = await ok(claim(s.t, s.other, "review"));
  const done = await ok(end(s.t, s.other, h, "done", { question_review: MIXED }));
  expect(done.request_state).toBe("shaping");
  const r = await get(s.t, s.t.alex, `/requests/${code}`);
  const shape = r.shape as Json;
  expect([shape.status, shape.open]).toEqual(["questions", [2]]);
  const [a, b] = shape.reviewed as Json[];
  expect([a?.answered_by, a?.option, a?.why]).toEqual([
    "reviewer",
    2,
    "The Request text names the page.",
  ]);
  expect(a?.agent).toBe("reviewer");
  expect([b?.answered_by, b?.option, b?.why, b?.agent]).toEqual([
    "person",
    null,
    "The storage is a real choice.",
    null,
  ]);
  // The end repeats with the same key and gives the same answer.
  expect(await ok(end(s.t, s.other, h, "done", { question_review: MIXED }))).toEqual(done);
});

test("a result that answers every question leaves nothing open", async () => {
  const s = await setup();
  const code = await round(s);
  const h = await ok(claim(s.t, s.other, "review"));
  await ok(end(s.t, s.other, h, "done", { question_review: ALL }));
  const shape = (await get(s.t, s.t.alex, `/requests/${code}`)).shape as Json;
  expect([shape.status, shape.open]).toEqual(["ready", []]);
  expect((shape.reviewed as Json[]).map((e) => e.answered_by)).toEqual(["reviewer", "reviewer"]);
});

test("an invalid result ends the Run as failed and the whole round goes to a person", async () => {
  const s = await setup();
  const code = await round(s);
  const h = await ok(claim(s.t, s.other, "review"));
  // Question 2 is not covered.
  const bad = { answers: [MIXED.answers[0]] };
  const done = await ok(end(s.t, s.other, h, "bad", { question_review: bad }));
  expect(done.waits).toBe("person");
  const db = getProjectDb(s.t.srv.state.projects, s.t.pid);
  expect(workPlanReview(db, String((h.run as Json).id))?.state).toBe("failed");
  const shape = (await get(s.t, s.t.alex, `/requests/${code}`)).shape as Json;
  expect([shape.status, shape.open]).toEqual(["questions", [1, 2]]);
});

test("an end that gives no result, or two, is refused", async () => {
  const s = await setup();
  await round(s);
  const h = await ok(claim(s.t, s.other, "review"));
  expect((await end(s.t, s.other, h, "none", {})).status).toBe(400);
  const both = { question_review: ALL, failed: "x" };
  expect((await end(s.t, s.other, h, "both", both)).status).toBe(400);
});

test("a non-reviewer agent, a stale fence and a reused key with another body are refused", async () => {
  const s = await setup();
  await round(s);
  // The planner's own family is refused the claim; it cannot end the Run either.
  await expectError(await claim(s.t, s.same, "twin"), 422, "work.move_refused");
  const h = await ok(claim(s.t, s.other, "review"));
  const run = h.run as Json;
  const path = `/plan-reviews/${String(run.id)}/end`;
  await expectError(
    await post(s.t, s.same, path, { fence: run.fence, key: "x", question_review: ALL }),
    410,
    "work.run_gone",
  );
  await expectError(
    await post(s.t, s.other, path, {
      fence: Number(run.fence) + 1,
      key: "x",
      question_review: ALL,
    }),
    410,
    "work.run_gone",
  );
  await ok(end(s.t, s.other, h, "done", { question_review: MIXED }));
  const reused = await end(s.t, s.other, h, "done", { question_review: ALL });
  expect(reused.status).toBeGreaterThanOrEqual(400);
  expect(reused.status).not.toBe(410);
});

test("a question review that is not renewed expires and the round goes to a person", async () => {
  const s = await setup();
  const code = await round(s);
  const h = await ok(claim(s.t, s.other, "review"));
  const run = h.run as Json;
  const renewed = await ok(
    post(s.t, s.other, `/plan-reviews/${String(run.id)}/renew`, { fence: run.fence }),
  );
  expect(renewed.lease_until).toBeDefined();
  s.t.srv.clock.advance(11 * 60_000);
  const { sweepRuns } = await import("../src/work/sweep.ts");
  sweepRuns(s.t.srv.state);
  const db = getProjectDb(s.t.srv.state.projects, s.t.pid);
  expect(workPlanReview(db, String(run.id))?.state).toBe("expired");
  const shape = (await get(s.t, s.t.alex, `/requests/${code}`)).shape as Json;
  expect(shape.status).toBe("questions");
});
