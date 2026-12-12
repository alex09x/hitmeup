/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The question round as an input of the plan review Run: the status it leaves
// (review, or questions for a person), the reviewer's answers and the hand-over
// of the open ones, the fallbacks that send the whole round to a person, and
// who answered each question and why in the journal and the thread.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { questionReview } from "@hitmeup/proto";
import { closeProject, openProject } from "../src/project/index.ts";
import { setProjectSetting } from "../src/project/settings.ts";
import { workRequest } from "../src/project/work.ts";
import {
  workPlanReview,
  workPlanReviewExpire,
  workPlanReviewPending,
} from "../src/project/work-plan-review.ts";
import { type PlanReviewEnd, workPlanReviewEnd } from "../src/project/work-plan-review-end.ts";
import { workShape, workShapePending } from "../src/project/work-shape.ts";
import { workShapeClaim } from "../src/project/work-shape-attempts.ts";
import { workShapeAnswer, workShapeEnd } from "../src/project/work-shape-outcome.ts";
import { workShapeAnswerRecords } from "../src/project/work-shape-qreview.ts";
import {
  workQuestionRoundRecheck,
  workQuestionRoundsStranded,
} from "../src/project/work-shape-qsweep.ts";
import { lineIn } from "./board-support.ts";
import { projectBelow } from "./migrate-support.ts";
import type { World } from "./resubmit-support.ts";
import {
  by,
  claim,
  digest,
  journal,
  refusal,
  reply,
  review,
  type Who,
  world,
} from "./work-plan-review-support.ts";

const PROFILES = '[{"name":"web","rev":1,"sha256":"abc"}]';
const QS = [
  {
    text: "Which database holds the pages?",
    options: ["SQLite file", "Postgres server"],
    recommended: 1,
  },
  { text: "Who may edit a page?", options: ["Everyone", "Owners only"], recommended: 2 },
  { text: "Keep the history of a page?", options: ["Yes", "No"], recommended: 1 },
];
const WHY = [
  "The Request names a local file.",
  "The rules say owners edit.",
  "The Request asks for history.",
] as const;

type Entry = questionReview.QuestionReviewEntry;
const answer = (question: number, option: number): Entry => ({
  question,
  kind: "answer",
  option,
  why: WHY[question - 1] ?? "",
});
const handOver = (question: number, why = "Both choices are real here."): Entry => ({
  question,
  kind: "person",
  why,
});
const answers = (...a: Entry[]): PlanReviewEnd => ({ kind: "answers", result: { answers: a } });

/** A planner (coordinator) of model family `family` that may shape in every chat. */
function coordinator(w: World, family = "codex"): Who {
  const who = w.who("PLN", "coordinator", family, 3);
  w.sql((c) => {
    for (const cap of ["post", "broadcast"])
      c.query(
        "INSERT OR IGNORE INTO capabilities(principal_id,capability,granted_by,granted_at) VALUES ('PLN',?1,'O',1)",
      ).run(cap);
  });
  return who;
}

/** Claim Request `id` to shape and end its Shape Run with the three questions. */
function questionsEnd(w: World, who: Who, id: string, n: string, thread?: object): void {
  const r = workRequest(w.db, id);
  if (r === null) throw new Error("no request");
  const [now, line] = w.b.tick();
  const claimed = workShapeClaim(
    w.db,
    id,
    r.rev,
    by(who.agent),
    {
      machine: null,
      provider: null,
      id: `SR-${n}`,
      key: `sk-${n}`,
      digest: digest(n),
      session: who.session,
      binding: { repo: "app", url: "/srv/app.git", base: "main", profiles: PROFILES },
      contained: false,
    },
    lineIn(r.chat_id, line, r.thread_id, now),
  );
  if (claimed === null) throw new Error("the Request was not offered for shaping");
  workShapeEnd(
    w.db,
    `SR-${n}`,
    claimed.run.request_rev,
    by(who.agent),
    {
      answers: [],
      key: `ek-${n}`,
      digest: digest(`e${n}`),
      session: who.session,
      post: lineIn(r.chat_id, `LS-${n}`, r.thread_id, now),
      max: 4096,
    },
    {
      kind: "questions",
      base: "b".repeat(40),
      questions: JSON.stringify(QS),
      lines: QS.map((q, i) => `${r.code}: Question ${i + 1}. ${q.text}`),
      ...(thread === undefined ? {} : { thread: thread as never }),
    },
  );
}

/** A person (`O`) answers round 1 of Request `id` with the choices JSON `choices`. */
function personAnswers(w: World, id: string, choices: string): void {
  const r = workRequest(w.db, id);
  if (r === null) throw new Error("no request");
  const [now, line] = w.b.tick();
  const post = lineIn(r.chat_id, line, r.thread_id, now);
  const sent = { ...post, msg: { ...post.msg, sender_id: "O" } };
  workShapeAnswer(w.db, id, r.rev, 1, choices, { actor: "O", role: null, now }, sent);
}

const nameOf = (w: World, id: string) =>
  w.sql((c) =>
    c.query<{ name: string }, [string]>("SELECT name FROM principals WHERE id=?1").get(id),
  )?.name ?? id;

const thread = (w: World, id: string): string[] =>
  w.sql((c) =>
    c
      .query<{ body: string }, [string]>(
        "SELECT body FROM messages WHERE thread_id=?1 ORDER BY rowid",
      )
      .all(workRequest(w.db, id)?.thread_id ?? "")
      .map((m) => m.body),
  );

const status = (w: World, id: string) => workShape(w.db, id)?.status;

test("c1, c2: in auto mode a questions end waits in review, and a reviewer that answers all makes it ready", () => {
  const { w, reviewer } = world();
  const who = coordinator(w);
  w.b.request("RA", "c-RA");
  questionsEnd(w, who, "RA", "a");
  expect(status(w, "RA")).toBe("review");
  expect(workShape(w.db, "RA")?.answers).toBeNull();
  expect(workRequest(w.db, "RA")?.state).toBe("shaping");
  // Offered to the reviewer, not to the Coordinator and not to a person.
  expect(workPlanReviewPending(w.db).map((r) => r.id)).toEqual(["RA"]);
  expect(workShapePending(w.db)).toEqual([]);
  expect(thread(w, "RA").at(-1)).toContain("waits for the plan reviewer");

  const out = JSON.parse(
    review(w, "RA", "Q1", reviewer, answers(answer(1, 1), answer(2, 2), answer(3, 1))),
  );
  expect(out).toMatchObject({
    request_state: "shaping",
    verdict: null,
    waits: null,
    shape: "ready",
  });
  const s = workShape(w.db, "RA");
  expect([s?.status, s?.answers]).toEqual(["ready", "[1,2,1]"]);
  expect(workPlanReview(w.db, "Q1")).toMatchObject({ state: "done", input: "questions" });
  expect(
    workShapeAnswerRecords(w.db, "RA").map((a) => [
      a.question,
      a.answered_by,
      a.agent_id,
      a.option,
      a.why,
    ]),
  ).toEqual([
    [1, "reviewer", "REV", 1, WHY[0]],
    [2, "reviewer", "REV", 2, WHY[1]],
    [3, "reviewer", "REV", 1, WHY[2]],
  ]);
  // The Coordinator may draft now; the question round is not reviewed twice.
  expect(workShapePending(w.db).map((r) => r.id)).toEqual(["RA"]);
  expect(workPlanReviewPending(w.db)).toEqual([]);

  // The journal and the thread name the reviewer and the one-line why of every question.
  const [entry] = journal(w, "RA", "shape_auto_answer");
  const name = nameOf(w, "REV");
  expect(entry).toMatchObject({ actor_id: "REV", to_state: "shaping" });
  expect(entry?.note).toContain(name);
  for (const why of WHY) expect(entry?.note).toContain(why);
  const lines = thread(w, "RA");
  expect(lines.filter((l) => l.includes(`answered by the reviewer ${name}`))).toHaveLength(3);
  expect(lines.some((l) => l.includes("2b (Owners only)") && l.includes(WHY[1] as string))).toBe(
    true,
  );
  expect(lines.at(-1)).toContain("answered the question round");
});

test("c3: a reviewer that hands questions over leaves only those open, and the person's answer merges", () => {
  const { w, reviewer } = world();
  const who = coordinator(w);
  w.b.request("RB", "c-RB");
  questionsEnd(w, who, "RB", "b");
  const out = JSON.parse(
    review(w, "RB", "Q1", reviewer, answers(answer(1, 1), handOver(2), answer(3, 2))),
  );
  expect(out).toMatchObject({ waits: "person", shape: "questions" });
  const s = workShape(w.db, "RB");
  expect([s?.status, s?.answers]).toEqual(["questions", "[1,0,2]"]);
  expect(workShapePending(w.db)).toEqual([]);
  const open = workShapeAnswerRecords(w.db, "RB").filter((a) => a.answered_by === "person");
  expect(open.map((a) => [a.question, a.option, a.agent_id, a.why])).toEqual([
    [2, null, null, "Both choices are real here."],
  ]);
  const [entry] = journal(w, "RB", "shape_auto_answer");
  expect(entry?.note).toContain("answered 2 of 3");
  expect(entry?.note).toContain("Question 2");
  expect(entry?.note).toContain("left for a person");
  expect(entry?.note).toContain("Both choices are real here.");
  expect(thread(w, "RB").some((l) => l.includes("Question 2 left for a person. Why: Both"))).toBe(
    true,
  );

  // Only the open question can be answered, and all of them.
  expect(refusal(() => personAnswers(w, "RB", "[2,2,2]"))).toBe("invalid");
  expect(refusal(() => personAnswers(w, "RB", "[0,0,0]"))).toBe("invalid");
  expect(refusal(() => personAnswers(w, "RB", '[{"question":3,"option":1}]'))).toBe("invalid");
  expect(refusal(() => personAnswers(w, "RB", "[0,3,0]"))).toBe("invalid");
  expect(status(w, "RB")).toBe("questions");

  // A reason of a person is text of one to 16000 characters, or left out.
  expect(refusal(() => personAnswers(w, "RB", '[{"question":2,"option":2,"why":"  "}]'))).toBe(
    "invalid",
  );
  expect(refusal(() => personAnswers(w, "RB", '[{"question":2,"option":2,"why":7}]'))).toBe(
    "invalid",
  );

  const mine = "Owners only keeps the pages safe.";
  personAnswers(w, "RB", JSON.stringify([{ question: 2, option: 2, why: mine }]));
  const done = workShape(w.db, "RB");
  expect([done?.status, done?.answers]).toEqual(["ready", "[1,2,2]"]);
  const kept = workShapeAnswerRecords(w.db, "RB");
  expect(kept.map((a) => [a.question, a.answered_by, a.agent_id, a.option])).toEqual([
    [1, "reviewer", "REV", 1],
    [2, "person", "O", 2],
    [3, "reviewer", "REV", 2],
  ]);
  // The record keeps the person's own reason, and why the question was theirs.
  expect(kept.map((a) => [a.why, a.handover])).toEqual([
    [WHY[0], null],
    [mine, "Both choices are real here."],
    [WHY[2], null],
  ]);
  const [said] = journal(w, "RB", "shape_answer");
  expect(said?.actor_id).toBe("O");
  expect(said?.note).toContain(nameOf(w, "O"));
  expect(said?.note).toContain("2b (Owners only)");
  expect(said?.note).toContain(`Why: ${mine}`);
  expect(said?.note).toContain("Both choices are real here.");
  const personLine = thread(w, "RB").find((l) =>
    l.includes(`answered by ${nameOf(w, "O")} (a person)`),
  );
  expect(personLine).toContain(`Why: ${mine}`);
  expect(workShapePending(w.db).map((r) => r.id)).toEqual(["RB"]);
});

test("c3: the person may also answer the open questions as the full choices in question order", () => {
  const { w, reviewer } = world();
  const who = coordinator(w);
  w.b.request("RC", "c-RC");
  questionsEnd(w, who, "RC", "c");
  review(w, "RC", "Q1", reviewer, answers(handOver(1), answer(2, 1), handOver(3)));
  expect(workShape(w.db, "RC")?.answers).toBe("[0,1,0]");
  // The reviewer's own choice may be repeated, nothing else of a closed question.
  personAnswers(w, "RC", "[2,1,1]");
  expect(workShape(w.db, "RC")?.answers).toBe("[2,1,1]");
});

test("c4: a failed review sends the whole round to a person, and a repeated end returns the saved outcome", () => {
  const { w, reviewer } = world();
  const who = coordinator(w);
  w.b.request("RF", "c-RF");
  questionsEnd(w, who, "RF", "f");
  const fence = claim(w, "RF", "Q1", reviewer);
  const end: PlanReviewEnd = { kind: "failed", why: "The model was not available." };
  const first = workPlanReviewEnd(
    w.db,
    "Q1",
    fence,
    by("REV"),
    reply(w, "RF", reviewer, "k1"),
    end,
  );
  expect(JSON.parse(first)).toMatchObject({ waits: "person", shape: "questions" });
  expect(workPlanReviewEnd(w.db, "Q1", fence, by("REV"), reply(w, "RF", reviewer, "k1"), end)).toBe(
    first,
  );
  expect(workPlanReview(w.db, "Q1")?.state).toBe("failed");
  const s = workShape(w.db, "RF");
  expect([s?.status, s?.answers]).toEqual(["questions", null]);
  const records = workShapeAnswerRecords(w.db, "RF");
  expect(records.map((a) => [a.question, a.answered_by, a.option])).toEqual([
    [1, "person", null],
    [2, "person", null],
    [3, "person", null],
  ]);
  expect(records[0]?.why).toContain("The model was not available.");
  const [entry] = journal(w, "RF", "shape_auto_person");
  expect(entry?.note).toContain(nameOf(w, "REV"));
  expect(entry?.note).toContain("The model was not available.");
  expect(thread(w, "RF").at(-1)).toContain("waits for a person");
  // Nothing reviews it again; the person answers every question as before.
  expect(workPlanReviewPending(w.db)).toEqual([]);
  personAnswers(w, "RF", "[1,2,1]");
  expect(workShape(w.db, "RF")).toMatchObject({ status: "ready", answers: "[1,2,1]" });
  expect(journal(w, "RF", "shape_answer")[0]?.note).toContain("The model was not available.");
  // No reason was given by the person: the record says so, and keeps why the round was theirs.
  const answered = workShapeAnswerRecords(w.db, "RF");
  expect(answered[0]?.why).toBe("The person gave no reason.");
  expect(answered[0]?.handover).toContain("The model was not available.");
});

test("c4: an invalid result (a question left out, an option that is not there) goes to a person", () => {
  const { w, reviewer } = world();
  const who = coordinator(w);
  w.b.request("RI", "c-RI");
  questionsEnd(w, who, "RI", "i");
  const out = review(w, "RI", "Q1", reviewer, answers(answer(1, 1), answer(2, 2)));
  expect(JSON.parse(out)).toMatchObject({
    waits: "person",
    why: "Answer missing for questions 3.",
  });
  expect(workPlanReview(w.db, "Q1")?.state).toBe("failed");
  expect(status(w, "RI")).toBe("questions");

  w.b.request("RJ", "c-RJ");
  questionsEnd(w, who, "RJ", "j");
  review(w, "RJ", "Q2", reviewer, answers(answer(1, 3), answer(2, 2), answer(3, 1)));
  expect(status(w, "RJ")).toBe("questions");
  expect(workShape(w.db, "RJ")?.answers).toBeNull();
  // A plan verdict for a question round is invalid too.
  w.b.request("RK", "c-RK");
  questionsEnd(w, who, "RK", "k");
  review(w, "RK", "Q3", reviewer, { kind: "approve", why: "Looks fine." });
  expect(status(w, "RK")).toBe("questions");

  // A malformed result never throws: the review ends failed and the round is a person's.
  const malformed: [string, unknown][] = [
    ["RM", { answers: null }],
    ["RQ", { answers: [null] }],
    ["RR", { answers: [{ question: 1, kind: "person", why: 7 }] }],
    ["RS", null],
  ];
  malformed.forEach(([id, result], i) => {
    w.b.request(id, `c-${id}`);
    questionsEnd(w, who, id, id.toLowerCase());
    const out = review(w, id, `QM${i}`, reviewer, { kind: "answers", result: result as never });
    expect(JSON.parse(out)).toMatchObject({ waits: "person", shape: "questions" });
    expect(workPlanReview(w.db, `QM${i}`)?.state).toBe("failed");
    expect(status(w, id)).toBe("questions");
    expect(workShapeAnswerRecords(w.db, id)).toHaveLength(3);
    expect(journal(w, id, "shape_auto_person")).toHaveLength(1);
  });
});

test("c4: an expired review sends the whole round to a person", () => {
  const { w, reviewer } = world();
  const who = coordinator(w);
  w.b.request("RX", "c-RX");
  questionsEnd(w, who, "RX", "x");
  claim(w, "RX", "Q1", reviewer);
  const until = workPlanReview(w.db, "Q1")?.lease_until ?? 0;
  expect(workPlanReviewExpire(w.db, "Q1")).toBe(false);
  w.db.clock = () => until + 1;
  expect(workPlanReviewExpire(w.db, "Q1")).toBe(true);
  expect(workPlanReview(w.db, "Q1")?.state).toBe("expired");
  expect(status(w, "RX")).toBe("questions");
  expect(workShapeAnswerRecords(w.db, "RX")).toHaveLength(3);
  expect(journal(w, "RX", "shape_auto_person")[0]?.note).toContain("expired");
  expect(workPlanReviewPending(w.db)).toEqual([]);
});

test("c4, c5: an expiry swept with a thread line says in the thread that a person has the round", () => {
  const { w, reviewer } = world();
  const who = coordinator(w);
  w.b.request("RY", "c-RY");
  questionsEnd(w, who, "RY", "y");
  claim(w, "RY", "Q1", reviewer);
  const until = workPlanReview(w.db, "Q1")?.lease_until ?? 0;
  w.db.clock = () => until + 1;
  const r = workRequest(w.db, "RY");
  if (r === null) throw new Error("no request");
  const [now, line] = w.b.tick();
  const post = lineIn(r.chat_id, line, r.thread_id, now);
  expect(workPlanReviewExpire(w.db, "Q1", { post, max: 4096 })).toBe(true);
  expect(status(w, "RY")).toBe("questions");
  const last = thread(w, "RY").at(-1);
  expect(last).toContain("Question round 1 waits for a person");
  expect(last).toContain("The question review expired.");
  // Expiring again changes nothing and writes no second line.
  const count = thread(w, "RY").length;
  expect(workPlanReviewExpire(w.db, "Q1", { post, max: 4096 })).toBe(false);
  expect(thread(w, "RY")).toHaveLength(count);
});

test("c4: with no reviewer of another model family the round goes straight to a person", () => {
  const { w } = world();
  // The only reviewer is of the planner's family.
  const who = coordinator(w, "claude");
  w.b.request("RN", "c-RN");
  questionsEnd(w, who, "RN", "n");
  expect(status(w, "RN")).toBe("questions");
  expect(workPlanReviewPending(w.db)).toEqual([]);
  const records = workShapeAnswerRecords(w.db, "RN");
  expect(records.map((a) => a.answered_by)).toEqual(["person", "person", "person"]);
  expect(records[0]?.why).toContain("No reviewer of another model family");
  expect(journal(w, "RN", "shape_finished")[0]?.note).toContain(
    "No reviewer of another model family",
  );
  personAnswers(w, "RN", "[1,1,1]");
  expect(workShape(w.db, "RN")?.answers).toBe("[1,1,1]");
});

const revoke = (w: World, agent: string) =>
  w.sql((c) => c.query("UPDATE work_runners SET revoked_at=1 WHERE agent_id=?1").run(agent));

test("c4: a round waiting for a claim goes to a person when its last independent reviewer is revoked", () => {
  const { w, reviewer } = world();
  const who = coordinator(w);
  w.b.request("RV", "c-RV");
  questionsEnd(w, who, "RV", "v");
  expect(status(w, "RV")).toBe("review");
  // A reviewer is still there: the sweep leaves the round for it.
  expect(workQuestionRoundsStranded(w.db)).toEqual([]);
  expect(workQuestionRoundRecheck(w.db, "RV", null)).toBe(false);
  expect(status(w, "RV")).toBe("review");
  revoke(w, reviewer.agent);
  expect(workQuestionRoundsStranded(w.db)).toEqual([{ request_id: "RV", agent_id: "PLN" }]);
  const r = workRequest(w.db, "RV");
  if (r === null) throw new Error("no request");
  const [now, line] = w.b.tick();
  const post = lineIn(r.chat_id, line, r.thread_id, now);
  expect(workQuestionRoundRecheck(w.db, "RV", { post, max: 4096 })).toBe(true);
  expect(status(w, "RV")).toBe("questions");
  expect(workShape(w.db, "RV")?.answers).toBeNull();
  const records = workShapeAnswerRecords(w.db, "RV");
  expect(records.map((a) => a.answered_by)).toEqual(["person", "person", "person"]);
  expect(records[0]?.why).toContain("No reviewer of another model family");
  expect(journal(w, "RV", "shape_auto_person")[0]?.note).toContain(
    "No reviewer of another model family",
  );
  const last = thread(w, "RV").at(-1);
  expect(last).toContain("Question round 1 waits for a person");
  expect(last).toContain("No reviewer of another model family");
  // Nothing is offered to a reviewer, and a repeat moves nothing and writes no second line.
  const count = thread(w, "RV").length;
  expect(workQuestionRoundsStranded(w.db)).toEqual([]);
  expect(workQuestionRoundRecheck(w.db, "RV", { post, max: 4096 })).toBe(false);
  expect(thread(w, "RV")).toHaveLength(count);
  expect(workPlanReviewPending(w.db)).toEqual([]);
  personAnswers(w, "RV", "[1,2,1]");
  expect(workShape(w.db, "RV")?.answers).toBe("[1,2,1]");
});

test("c4: the recheck leaves a round whose review runs, and a revoked holder's lease still expires", () => {
  const { w, reviewer } = world();
  const who = coordinator(w);
  w.b.request("RH", "c-RH");
  questionsEnd(w, who, "RH", "h");
  claim(w, "RH", "Q1", reviewer);
  revoke(w, reviewer.agent);
  // The lease is live: the Run owns the round; its expiry decides.
  expect(workQuestionRoundsStranded(w.db)).toEqual([]);
  expect(status(w, "RH")).toBe("review");
  const until = workPlanReview(w.db, "Q1")?.lease_until ?? 0;
  w.db.clock = () => until + 1;
  expect(workPlanReviewExpire(w.db, "Q1")).toBe(true);
  expect(status(w, "RH")).toBe("questions");
});

test("c1, c6: person mode and ask-origin Requests keep the old flow and record nothing", () => {
  const { w } = world();
  const who = coordinator(w);
  setProjectSetting(w.db, "plan_approval", "person", "O");
  w.b.request("RP", "c-RP");
  questionsEnd(w, who, "RP", "p");
  expect(status(w, "RP")).toBe("questions");
  expect(workPlanReviewPending(w.db)).toEqual([]);
  expect(workShapeAnswerRecords(w.db, "RP")).toEqual([]);
  expect(journal(w, "RP", "shape_finished")[0]?.note).toBeNull();
  expect(thread(w, "RP").at(-1)).toContain("waits for a person");
  personAnswers(w, "RP", "[2,1,2]");
  expect(workShape(w.db, "RP")).toMatchObject({ status: "ready", answers: "[2,1,2]" });
  expect(journal(w, "RP", "shape_answer")[0]?.note).toBeNull();

  // A Request that came by an ask puts its questions into the ask thread: asking, never review.
  setProjectSetting(w.db, "plan_approval", "auto", "O");
  w.b.request("RO", "c-RO");
  w.sql((c) =>
    c.run(
      `INSERT INTO work_ask_origins(request_id,link_id,ask_id,origin_project,origin_ticket,origin_title,
         asker,undeliverable,created_at) VALUES ('RO','L1','K1','PX','T9','Pages','A',1,1)`,
    ),
  );
  questionsEnd(w, who, "RO", "o", { text: "Which storage?", author: "PLN", project: "P1" });
  expect(status(w, "RO")).toBe("asking");
  expect(workPlanReviewPending(w.db)).toEqual([]);
  expect(workShapeAnswerRecords(w.db, "RO")).toEqual([]);
});

test("c5: a database below the migration opens with its review rows and shapes kept", () => {
  const path = projectBelow(116, (c) => {
    c.run(`
      INSERT INTO principals(id,name,kind,account_id,role,created_at)
        VALUES('A','alex','human','ACCOUNT','owner',1);
      INSERT INTO principals(id,name,kind,created_at) VALUES('G','agent','agent',1);
      INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
        VALUES('R','site','Site','shaping','P','RMSG','A',1,1);
      INSERT INTO work_shapes(request_id,status,round,questions,answers) VALUES('R','questions',1,'[]','[1]');
      INSERT INTO work_plan_reviews(id,request_id,spec_rev,round,state,agent_id,device_id,family,
          lease_until,fence,claim_key,claim_digest,verdict,reason,created_at)
        VALUES('PR','R',1,1,'done','G','D','claude',1,1,'k',x'00','approve','Fine.',1);`);
  });
  type Row = Record<string, unknown>;
  const dump = (db: Database) =>
    ["work_shapes", "work_plan_reviews"].map((t) => db.query(`SELECT * FROM ${t}`).all() as Row[]);
  const before = new Database(path);
  expect(
    before.query("SELECT name FROM sqlite_master WHERE name='work_shape_answers'").get(),
  ).toBeNull();
  const kept = dump(before);
  before.close();

  closeProject(openProject(path));
  const raw = new Database(path);
  const same = dump(raw).map((rows) => rows.map(({ input: _, lost: __, ...row }) => row));
  expect(same).toEqual(kept);
  expect(raw.query("SELECT input FROM work_plan_reviews WHERE id='PR'").get()).toEqual({
    input: "plan",
  });
  expect(raw.query("SELECT count(*) AS n FROM work_shape_answers").get()).toEqual({ n: 0 });
  expect(() =>
    raw.run(
      "INSERT INTO work_shape_answers(request_id,question,answered_by,why) VALUES('R',1,'robot','x')",
    ),
  ).toThrow();
  raw.close();
});
