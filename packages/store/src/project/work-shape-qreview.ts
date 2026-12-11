/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The question round of a planner Run as an input of the plan review Run (no
// Rust counterpart). Under `plan_approval` auto, a questions end of a Request
// without an ask origin leaves the round in status `review`; the review Run
// answers what follows from the Request and hands the rest to a person. The
// outcome is kept per question in work_shape_answers: who answers it and why.
// A review that fails, expires or is invalid, or a project with no independent
// reviewer, sends the whole round to a person: a Request never stalls.

import type { Database } from "bun:sqlite";
import { type shape as protoShape, questionReview } from "@hitmeup/proto";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";
import { heldByGroupTx } from "./request-groups-order.ts";
import { effectivePlanApprovalTx } from "./settings.ts";
import { type By, type Post, type Request, requestTx } from "./work.ts";
import type { Planner, PlanReview } from "./work-plan-review.ts";
import type { PlanReviewEnd, PlanReviewReply } from "./work-plan-review-end.ts";
import { lineTx } from "./work-run-end.ts";
import { getShape, lineOf, record } from "./work-shape.ts";
import { reviewerExists } from "./work-shape-qreviewer.ts";

/** The status of a question round that waits for the review Run. */
export const REVIEW = "review";

/** Who answers a question of a reviewed round, and why. */
export interface RoundAnswer {
  /** The question, starting at 1. */
  question: number;
  answered_by: "reviewer" | "person";
  /** The reviewer or the person that answered; null while a person has not. */
  agent_id: string | null;
  review_id: string | null;
  /** The chosen option, starting at 1; null while a person has not answered. */
  option: number | null;
  /**
   * The reviewer's why; for a person's question, why it was left to a person
   * until a person answers, then the person's reason for the option.
   */
  why: string;
  /** Why the question was left to a person, once a person has answered it; else null. */
  handover: string | null;
}

export const NO_REVIEWER =
  "No reviewer of another model family is available for the question round.";
const WRONG_END = "A question review ends with answers.";
/** The longest line this module writes into a thread. */
export const LINE_MAX = 600;

export const nameOf = (c: Database, id: string): string =>
  c.query<{ name: string }, [string]>("SELECT name FROM principals WHERE id=?1").get(id)?.name ??
  id;

/** `text` on one line, at most `n` characters. */
export const oneLine = (text: string, n = 300): string =>
  [...text.replace(/\s+/g, " ").trim()].slice(0, n).join("");

/** The answer line style of the board: question 2, option 1 is `2a`. */
export const choice = (
  qs: readonly protoShape.Question[],
  question: number,
  option: number,
): string =>
  `${question}${String.fromCharCode(96 + option)} (${qs[question - 1]?.options[option - 1] ?? ""})`;

/** The agent and model family of the Shape Run that ended Request `id`'s round with questions. */
export function questionPlannerTx(c: Database, id: string): Planner | null {
  return c
    .query<Planner, [string, string]>(
      `SELECT h.agent_id AS agent_id, s.family AS family FROM work_shape_runs h
         LEFT JOIN work_sources s ON s.run_id=h.id
         WHERE h.request_id=?1 AND h.state='done' AND h.outcome->>'shape'=?2
         ORDER BY h.request_rev DESC LIMIT 1`,
    )
    .get(id, REVIEW);
}

/**
 * The ids (oldest change first) of the Requests whose question round waits for
 * its review at `now`, or only `only` when it does. The round is reviewed once:
 * a Request with a done or live review of its questions is not among them.
 */
export function awaitingQuestionIds(c: Database, now: number, only: string | null): string[] {
  if (effectivePlanApprovalTx(c) !== "auto") return [];
  return c
    .query<{ id: string }, [number, string | null, string]>(
      `SELECT r.id AS id FROM work_requests r JOIN work_shapes s ON s.request_id=r.id
         WHERE r.state='shaping' AND s.status=?3 AND r.cancel_pending=0 AND r.approval<>'pending'
           AND (?2 IS NULL OR r.id=?2)
           AND NOT EXISTS(SELECT 1 FROM work_plan_reviews p WHERE p.request_id=r.id AND p.input='questions'
             AND (p.state='done' OR (p.state='running' AND p.lease_until>?1)))
         ORDER BY r.updated_at, r.id`,
    )
    .all(now, only, REVIEW)
    .map(({ id }) => id)
    .filter((id) => heldByGroupTx(c, id) === null && questionPlannerTx(c, id) !== null);
}

/** The kept answers of Request `id`'s question round, in question order. */
export function answerRecords(c: Database, id: string): RoundAnswer[] {
  return c
    .query<RoundAnswer, [string]>(
      `SELECT question,answered_by,agent_id,review_id,option,why,handover FROM work_shape_answers
         WHERE request_id=?1 ORDER BY question`,
    )
    .all(id);
}

export function workShapeAnswerRecords(db: ProjectDb, id: string): RoundAnswer[] {
  return read(db, (c) => answerRecords(c, id));
}

/** Leave all `count` questions of Request `id` to a person, each with `why`. */
function keepForPerson(c: Database, id: string, count: number, why: string, review: string | null) {
  c.query("DELETE FROM work_shape_answers WHERE request_id=?1").run(id);
  for (let q = 1; q <= count; q++) {
    c.query(
      "INSERT INTO work_shape_answers(request_id,question,answered_by,review_id,why) VALUES (?1,?2,'person',?3,?4)",
    ).run(id, q, review, why);
  }
}

export const questionsOf = (json: string | null): protoShape.Question[] =>
  JSON.parse(json ?? "[]") as protoShape.Question[];

/** Where a question round of Request `r` goes when a Shape Run `run` ends with questions. */
export interface Route {
  status: "review" | "questions";
  /** Why the round goes to a person although plans are reviewed, for the journal. */
  note: string | null;
}

/**
 * The status a questions end (without an ask origin) leaves: `review` when
 * `plan_approval` is auto and a reviewer of another model family exists,
 * otherwise `questions` for a person. A round that cannot be reviewed keeps
 * its record, each question left to a person with the reason.
 */
export function routeRound(
  db: ProjectDb,
  tx: Database,
  r: Request,
  run: { id: string; agent_id: string },
  by: By,
  questions: string,
): Route {
  tx.query("DELETE FROM work_shape_answers WHERE request_id=?1").run(r.id);
  if (effectivePlanApprovalTx(tx) !== "auto") return { status: "questions", note: null };
  const family =
    tx
      .query<{ family: string | null }, [string]>("SELECT family FROM work_sources WHERE run_id=?1")
      .get(run.id)?.family ?? null;
  if (reviewerExists(tx, db, r, { agent_id: run.agent_id, family }, by.now))
    return { status: REVIEW, note: null };
  keepForPerson(tx, r.id, questionsOf(questions).length, NO_REVIEWER, null);
  return { status: "questions", note: `${NO_REVIEWER} A person answers the round.` };
}

/** The thread line that says the round waits for a person, with the reason. */
export const personBody = (r: Request, why: string): string =>
  `${r.code}: Question round 1 waits for a person. ${oneLine(why)}`;

/**
 * Send the whole round of `r` (status `review`) to a person, with a journal
 * entry `shape_auto_person` and the thread line `say` writes (it is called only
 * when the round moves); false when the round is not in review.
 */
export function roundToPerson(
  c: Database,
  r: Request,
  by: By,
  why: string,
  say: () => string | null,
  review: string | null,
): boolean {
  const now = requestTx(c, r.id);
  const round = getShape(c, r.id);
  if (now === null || round === null || now.state !== "shaping" || now.cancel_pending) return false;
  if (round.status !== REVIEW) return false;
  c.query(
    "UPDATE work_shapes SET status='questions',answers=NULL,failed=0 WHERE request_id=?1",
  ).run(r.id);
  keepForPerson(c, r.id, questionsOf(round.questions).length, why, review);
  record(
    c,
    now,
    "shaping",
    by,
    "shape_auto_person",
    `${why} A person answers the whole round.`,
    say(),
  );
  return true;
}

/** A line of a Request's thread to write, at most `max` characters. */
export interface Line {
  post: Post;
  max: number;
}

/**
 * Expire the running question reviews of `request` whose lease ended; the round
 * then goes to a person, with a thread line when `line` is given (a claim that
 * sweeps has none: the journal entry says it).
 */
export function expireQuestionRuns(
  db: ProjectDb,
  c: Database,
  request: string,
  by: By,
  line: Line | null,
): void {
  const changed = c
    .query(
      `UPDATE work_plan_reviews SET state='expired', ended_at=?2
         WHERE request_id=?1 AND state='running' AND input='questions' AND lease_until<=?2`,
    )
    .run(request, by.now).changes;
  const r = changed > 0 ? requestTx(c, request) : null;
  if (r === null) return;
  const why = "The question review expired.";
  const say = () =>
    line === null
      ? null
      : lineTx(
          db,
          c,
          lineOf(line.post, r.thread_id),
          oneLine(personBody(r, why), LINE_MAX),
          line.max,
        );
  roundToPerson(c, r, by, why, say, null);
}

/** Save the end of review `run` and the outcome JSON for a repeat of the same key. */
function settle(
  tx: Database,
  r: Request,
  run: PlanReview,
  by: By,
  reply: PlanReviewReply,
  state: "done" | "failed",
  reason: string,
  out: { waits: "person" | null; why: string | null; shape: string },
): string {
  const rev = requestTx(tx, r.id)?.rev ?? r.rev;
  const json = JSON.stringify({ request_state: "shaping", verdict: null, rev, ...out });
  tx.query(
    `UPDATE work_plan_reviews SET state=?2,verdict=NULL,reason=?3,question=NULL,end_key=?4,end_digest=?5,
            outcome=?6,ended_at=?7 WHERE id=?1`,
  ).run(run.id, state, reason, reply.key, reply.digest, json, by.now);
  return json;
}

/**
 * End question review `run` of Request `r` as `end` says (the caller has checked
 * the Run is live and its key is new). Valid answers are kept per question; a
 * failed or invalid end sends the whole round to a person. The outcome (JSON).
 */
export function endQuestions(
  db: ProjectDb,
  tx: Database,
  r: Request,
  run: PlanReview,
  by: By,
  reply: PlanReviewReply,
  end: PlanReviewEnd,
): string {
  const qs = questionsOf(getShape(tx, r.id)?.questions ?? null);
  const name = nameOf(tx, by.actor);
  // The result is untrusted: check its shape and the rules with the proto
  // schema before anything reads it, so a malformed one reaches the person path.
  let result: questionReview.QuestionReviewResult | null = null;
  let bad: string | null = null;
  if (end.kind === "failed") bad = end.why;
  else if (end.kind !== "answers") bad = WRONG_END;
  else {
    const parsed = questionReview.questionReviewResult(qs).safeParse(end.result);
    if (parsed.success) result = parsed.data;
    else bad = parsed.error.issues[0]?.message ?? "The question review result is invalid.";
  }
  const merged = result === null ? null : questionReview.mergeAnswers(qs, result);
  const post = (body: string): string | null =>
    reply.post === null
      ? null
      : lineTx(db, tx, lineOf(reply.post, r.thread_id), oneLine(body, LINE_MAX), reply.max);
  if (bad !== null || result === null || merged === null || typeof merged === "string") {
    const why = `The question review by ${name} did not succeed: ${oneLine(bad ?? WRONG_END)}`;
    roundToPerson(tx, r, by, why, () => post(personBody(r, why)), run.id);
    return settle(tx, r, run, by, reply, "failed", why, {
      waits: "person",
      why: bad ?? WRONG_END,
      shape: "questions",
    });
  }
  tx.query("DELETE FROM work_shape_answers WHERE request_id=?1").run(r.id);
  const entries = [...result.answers].sort((a, b) => a.question - b.question);
  const notes: string[] = [];
  for (const e of entries) {
    const mine = e.kind === "answer";
    tx.query(
      `INSERT INTO work_shape_answers(request_id,question,answered_by,agent_id,review_id,option,why)
         VALUES (?1,?2,?3,?4,?5,?6,?7)`,
    ).run(
      r.id,
      e.question,
      mine ? "reviewer" : "person",
      mine ? by.actor : null,
      run.id,
      e.kind === "answer" ? e.option : null,
      e.why,
    );
    const said = oneLine(e.why);
    const what =
      e.kind === "answer"
        ? `answered by the reviewer ${name}: ${choice(qs, e.question, e.option)}`
        : "left for a person";
    post(`${r.code}: Question ${e.question} ${what}. Why: ${said}`);
    notes.push(
      `Question ${e.question} (${oneLine(qs[e.question - 1]?.text ?? "", 120)}): ${what}. Why: ${said}`,
    );
  }
  const status = merged.open.length === 0 ? "ready" : "questions";
  tx.query("UPDATE work_shapes SET status=?2,answers=?3,failed=0,why=NULL WHERE request_id=?1").run(
    r.id,
    status,
    JSON.stringify(merged.choices),
  );
  const answered = qs.length - merged.open.length;
  const summary =
    status === "ready"
      ? `The reviewer ${name} answered the question round. The Coordinator can draft the spec and plan.`
      : `The reviewer ${name} answered ${answered} of ${qs.length} questions; questions ${merged.open.join(", ")} wait for a person.`;
  record(
    tx,
    r,
    "shaping",
    by,
    answered > 0 ? "shape_auto_answer" : "shape_auto_person",
    [`${name} (${run.family}): ${summary}`, ...notes].join("\n").slice(0, 8000),
    post(`${r.code}: ${summary}`),
  );
  return settle(tx, r, run, by, reply, "done", summary, {
    waits: status === "ready" ? null : "person",
    why: null,
    shape: status,
  });
}
