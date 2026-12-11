/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How a plan review Run ends and what a person does with its question. The
// reviewer says approve (the plan is accepted by the reviewer and the Request
// goes to Building), return (the draft goes back to the planner with the
// remarks) or person (a question for a person). Whatever the reviewer cannot
// settle (a limit, an open comment, a changed repository) leaves the draft
// for a person, with a journal entry that says why.

import type { Database } from "bun:sqlite";
import { planReview, type questionReview } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { isKind, StoreError } from "../error.ts";
import { sameBytes } from "../ops.ts";
import { immediate } from "../tx.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { effectivePlanReviewRoundsTx } from "./settings.ts";
import { atRev, type By, type Post, type Request, requestTx } from "./work.ts";
import { ensureLeadRound } from "./work-plan-lead.ts";
import { findPlanReview, livePlanReview, type PlanReview } from "./work-plan-review.ts";
import { holdForPerson, lostReviews, noteLost, reviewReturns } from "./work-plan-review-limits.ts";
import { addNotes, badNote, notesText, planSize } from "./work-plan-review-notes.ts";
import { lineTx } from "./work-run-end.ts";
import { deviceTx } from "./work-runs.ts";
import { rule } from "./work-sender.ts";
import { getShape, human, lineOf, MAX_FAILURES, MAX_RETURNS, record } from "./work-shape.ts";
import { acceptPlan } from "./work-shape-plan.ts";
import { endQuestions } from "./work-shape-qreview.ts";

/**
 * What the reviewer says: a verdict of the wire shape, that the review failed,
 * or (for a Run that reads a question round) its answers.
 */
export type PlanReviewEnd =
  | planReview.PlanReviewResult
  | { kind: "failed"; why: string }
  | { kind: "answers"; result: questionReview.QuestionReviewResult };

export interface PlanReviewReply {
  key: string;
  digest: Uint8Array;
  session: string;
  /** The line template of the Request's thread; null when no line can be written. */
  post: Post | null;
  max: number;
}

/** The question of a plan review that needs a person. */
export type PlanQuestion = Extract<planReview.PlanReviewResult, { kind: "person" }>["question"];

/** A question waiting for a person's decision. */
export interface PlanCall {
  review_id: string;
  spec_rev: number;
  /** The reviewer agent that asked. */
  agent_id: string;
  question: PlanQuestion;
}

/** What a person answers: an option (the plan is approved) or a return of the draft with a note. */
export type PlanChoice =
  | { kind: "pick"; option: number }
  | { kind: "return"; note: string; option?: number };

const gone = () => new StoreError({ kind: "run_gone" });

export const nameOf = (c: Database, id: string): string =>
  c.query<{ name: string }, [string]>("SELECT name FROM principals WHERE id=?1").get(id)?.name ??
  id;

/** The saved outcome when `reply` repeats review `id`'s end; a different digest is refused. */
export function endAgain(c: Database, id: string, reply: PlanReviewReply): string | null {
  const saved = c
    .query<{ end_key: string; end_digest: Uint8Array; outcome: string }, [string]>(
      "SELECT end_key,end_digest,outcome FROM work_plan_reviews WHERE id=?1 AND end_key IS NOT NULL",
    )
    .get(id);
  if (saved === null) return null;
  if (saved.end_key !== reply.key) throw gone();
  if (sameBytes(saved.end_digest, reply.digest)) return saved.outcome;
  throw new StoreError({ kind: "idempotency_key_reused" });
}

/** The first `n` characters of `text`. */
const cut = (text: string, n = 500): string => [...text.trim()].slice(0, n).join("");

/** Where an ending left the Request. */
export interface Settled {
  state: string;
  /** `person` when the draft now waits for a person, `lead` when it goes to a lead round. */
  waits: "person" | "lead" | null;
}

const LEFT = "A person decides on this draft.";

/** Approve: accept the plan as the reviewer; when it cannot be accepted now, leave it for a person. */
function approve(
  db: ProjectDb,
  tx: Database,
  r: Request,
  run: PlanReview,
  by: By,
  reply: PlanReviewReply,
  why: string,
  notes: planReview.PlanNote[],
): Settled {
  const name = nameOf(tx, by.actor);
  tx.run("SAVEPOINT work_plan_approve");
  try {
    if (reply.post === null || r.spec === null) throw rule("No line can be written for the plan.");
    addNotes(tx, r.id, notes);
    acceptPlan(db, tx, r, by, reply.post, true);
    tx.query("UPDATE work_requests SET accepted_spec_rev=?2 WHERE id=?1").run(r.id, r.spec_rev);
    const body = `${r.code}: The plan was approved by the reviewer ${name}. Building.`;
    const line = lineTx(db, tx, lineOf(reply.post, r.thread_id), body, reply.max);
    record(
      tx,
      r,
      "building",
      by,
      "plan_approved",
      `Approved by ${name} (${run.family}): ${why}${notesText(notes)}`,
      line,
    );
    tx.run("RELEASE work_plan_approve");
    return { state: "building", waits: null };
  } catch (e) {
    tx.run("ROLLBACK TO work_plan_approve; RELEASE work_plan_approve");
    if (!(isKind(e, "work_rule") || isKind(e, "forbidden") || isKind(e, "not_found"))) throw e;
    const why2 = e instanceof StoreError ? e.message : String(e);
    holdForPerson(
      tx,
      r,
      by,
      `${name} approved the plan, but it cannot be accepted now. ${why2} ${LEFT}`,
    );
    return { state: r.state, waits: "person" };
  }
}

/** Return: the draft goes back to the planner with `remarks`; the last round leaves the next draft for a person. */
function giveBack(
  tx: Database,
  r: Request,
  run: PlanReview,
  by: By,
  reply: PlanReviewReply,
  db: ProjectDb,
  remarks: string,
): Settled {
  const name = nameOf(tx, by.actor);
  tx.query("UPDATE work_shapes SET status='ready',failed=0,feedback=?2 WHERE request_id=?1").run(
    r.id,
    remarks,
  );
  const body = `${r.code}: Plan review ${run.round} returned the draft to the planner with remarks.`;
  const line =
    reply.post === null ? null : lineTx(db, tx, lineOf(reply.post, r.thread_id), body, reply.max);
  // This return is not saved on its row yet.
  const used =
    (tx
      .query<{ n: number }, [string]>(
        "SELECT count(*) AS n FROM work_plan_reviews WHERE request_id=?1 AND state='done' AND verdict='return'",
      )
      .get(r.id)?.n ?? 0) + 1;
  const limit = effectivePlanReviewRoundsTx(tx);
  record(
    tx,
    r,
    "shaping",
    by,
    "plan_review_return",
    `Returned by ${name} (round ${used} of ${limit}): ${remarks}`,
    line,
  );
  if (used >= limit) {
    // The limit does not end in a wait for a person: the draft goes to a lead round.
    const fresh = requestTx(tx, r.id);
    if (fresh !== null) ensureLeadRound(tx, fresh, by);
    return { state: "shaping", waits: "lead" };
  }
  return { state: "shaping", waits: null };
}

/** Person: the question is stored on the review, and the Request waits for a person's decision. */
export function callPerson(
  db: ProjectDb,
  tx: Database,
  r: Request,
  by: By,
  reply: PlanReviewReply,
  q: PlanQuestion,
  /** The asker's role in the note: `reviewer` or `lead`. */
  role = "reviewer",
): Settled {
  const name = nameOf(tx, by.actor);
  const options = q.options.map((o, i) => `${i + 1}) ${o}`).join("; ");
  const who = role === "lead" ? `The lead ${name}, who took the plan,` : name;
  const note = `${who} asks a person: ${q.text} Options: ${options}. Recommended: ${q.recommended}. ${q.why}`;
  const body = `${r.code}: The plan review needs a person's decision: ${cut(q.text, 240)}`;
  const line =
    reply.post === null ? null : lineTx(db, tx, lineOf(reply.post, r.thread_id), body, reply.max);
  const op = role === "lead" ? "plan_lead_person_call" : "plan_person_call";
  record(tx, r, "shaping", by, op, note, line);
  return { state: "shaping", waits: "person" };
}

/**
 * End plan review `id` (fence `fence`) as `end` says; the outcome (JSON), the
 * same on a repeat of the same key and digest. Another digest under the key
 * is refused (`idempotency_key_reused`), another key after the end is gone.
 */
export function workPlanReviewEnd(
  db: ProjectDb,
  id: string,
  fence: number,
  asked: By,
  reply: PlanReviewReply,
  end: PlanReviewEnd,
): string {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const by: By = { ...asked, now: clock(db) };
      const run = findPlanReview(tx, id);
      if (run === null) throw gone();
      if (
        run.agent_id !== by.actor ||
        deviceTx(tx, by.actor, reply.session, by.now) !== run.device_id
      )
        throw gone();
      if (fence !== run.fence) throw gone();
      const saved = endAgain(tx, id, reply);
      if (saved !== null) return saved;
      const r = livePlanReview(tx, db, run, fence, by, reply.session);
      // A Run that reads the planner's question round has its own end.
      if (run.input === "questions") return endQuestions(db, tx, r, run, by, reply, end);
      let invalid: string | null = null;
      if (end.kind === "failed") invalid = end.why;
      else if (end.kind === "answers") invalid = "A plan review ends with a verdict.";
      else invalid = planReview.planReviewError(end) ?? null;
      if (invalid === null && end.kind === "approve")
        invalid = badNote(end.notes ?? [], planSize(tx, r.id));
      let verdict: string | null = null;
      let reason: string | null = invalid;
      let question: string | null = null;
      let settled: Settled;
      let state = "done";
      if (end.kind === "failed" || end.kind === "answers" || invalid !== null) {
        state = "failed";
        const before = lostReviews(tx, r.id, r.spec_rev);
        tx.query("UPDATE work_plan_reviews SET state='failed' WHERE id=?1").run(id);
        noteLost(tx, r.id, before, by);
        const lost = lostReviews(tx, r.id, r.spec_rev) >= MAX_FAILURES;
        settled = { state: r.state, waits: lost ? "person" : null };
      } else if (end.kind === "approve") {
        verdict = "approve";
        reason = end.why;
        settled = approve(db, tx, r, run, by, reply, end.why, end.notes ?? []);
      } else if (end.kind === "return") {
        verdict = "return";
        reason = end.remarks;
        settled = giveBack(tx, r, run, by, reply, db, end.remarks);
      } else {
        verdict = "person";
        reason = end.question.why;
        question = JSON.stringify(end.question);
        settled = callPerson(db, tx, r, by, reply, end.question);
      }
      const rev = requestTx(tx, r.id)?.rev ?? r.rev;
      const json = JSON.stringify({
        request_state: settled.state,
        verdict,
        rev,
        waits: settled.waits,
        why: state === "failed" ? invalid : null,
      });
      tx.query(
        `UPDATE work_plan_reviews SET state=?2,verdict=?3,reason=?4,question=?5,end_key=?6,end_digest=?7,
                outcome=?8,ended_at=?9 WHERE id=?1`,
      ).run(id, state, verdict, reason, question, reply.key, reply.digest, json, by.now);
      return json;
    }),
  );
}

/** The question of Request `id` that waits for a person's decision, or null. */
export function planCallTx(c: Database, id: string): PlanCall | null {
  const r = requestTx(c, id);
  if (r === null || r.state !== "shaping" || r.cancel_pending) return null;
  if (getShape(c, id)?.status !== "draft") return null;
  const row = c
    .query<{ id: string; agent_id: string; question: string }, [string, number]>(
      `SELECT id,agent_id,question FROM work_plan_reviews
         WHERE request_id=?1 AND spec_rev=?2 AND state='done' AND verdict='person' AND question IS NOT NULL
         ORDER BY ended_at DESC, rowid DESC LIMIT 1`,
    )
    .get(id, r.spec_rev);
  if (row === null) return null;
  return {
    review_id: row.id,
    spec_rev: r.spec_rev,
    agent_id: row.agent_id,
    question: JSON.parse(row.question) as PlanQuestion,
  };
}

/** The question of Request `id` that waits for a person's decision, or null. */
export function workPlanCall(db: ProjectDb, id: string): PlanCall | null {
  return read(db, (c) => planCallTx(c, id));
}

/**
 * A person decides the question of Request `id` (at revision `rev`): picking
 * an option approves the plan and the Request goes to Building; a return
 * sends the draft back to the planner with the note (and the option, when one
 * is named). The journal names the person, the question and the option.
 */
export function workPlanDecide(
  db: ProjectDb,
  id: string,
  rev: number,
  choice: PlanChoice,
  by: By,
  post: Post,
  max: number,
): Request {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const r = requestTx(tx, id);
      if (r === null) throw new StoreError({ kind: "not_found" });
      atRev(r.rev, rev);
      human(tx, db.projectId, r, by);
      const call = planCallTx(tx, id);
      if (call === null) throw rule("No plan question waits for a decision.");
      const options = call.question.options;
      const picked: number | null = choice.option ?? null;
      if (picked !== null && (!Number.isInteger(picked) || picked < 1 || picked > options.length)) {
        throw rule("Pick one of the options of the question.");
      }
      const name = nameOf(tx, by.actor);
      const said = picked === null ? "" : ` Chosen option ${picked}: ${options[picked - 1]}.`;
      const asked = `${name} decided the question "${call.question.text}" (asked by ${nameOf(tx, call.agent_id)}).`;
      if (choice.kind === "pick") {
        acceptPlan(db, tx, r, by, post, false);
        tx.query("UPDATE work_requests SET accepted_spec_rev=?2 WHERE id=?1").run(r.id, r.spec_rev);
        const body = `${r.code}: ${name} decided the plan question and approved the plan. Building.`;
        const line = lineTx(db, tx, lineOf(post, r.thread_id), body, max);
        record(
          tx,
          r,
          "building",
          by,
          "plan_decided",
          `${asked}${said} The plan is approved.`,
          line,
        );
      } else {
        if (choice.note.trim() === "") throw rule("Say what to change in the draft.");
        const shape = getShape(tx, id);
        if (shape === null) throw rule("There is no draft to return.");
        if (shape.returns >= MAX_RETURNS)
          throw rule("Three draft returns are used. Write the spec by hand.");
        const feedback = picked === null ? choice.note : `${said.trim()} ${choice.note}`;
        tx.query(
          "UPDATE work_shapes SET status='ready',returns=returns+1,failed=0,feedback=?2 WHERE request_id=?1",
        ).run(id, feedback);
        const body = `${r.code}: ${name} returned the draft with a decision.`;
        const line = lineTx(db, tx, lineOf(post, r.thread_id), body, max);
        record(
          tx,
          r,
          "shaping",
          by,
          "plan_decision_return",
          `${asked}${said} ${choice.note}`,
          line,
        );
        // At the limit the next draft goes to the lead, not to a reviewer.
        const fresh = requestTx(tx, id);
        if (fresh !== null && reviewReturns(tx, id) >= effectivePlanReviewRoundsTx(tx)) {
          ensureLeadRound(tx, fresh, by);
        }
      }
      const out = requestTx(tx, id);
      if (out === null) throw new StoreError({ kind: "not_found" });
      return out;
    }),
  );
}
