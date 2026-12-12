/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How a lead round of a plan review ends. The lead has read the Request, the
// spec, the plan and every earlier remark, and says approve (the plan is
// accepted as it is), edit (its new spec and Tickets replace the draft, are
// validated like a planner's plan, and are accepted) or person (a question
// with options for a person, stored and answered through the plan_person_call
// path). A result that breaks a rule is refused with `invalid` and the round
// stays claimed. A lead that cannot decide ends with `failed`: the round is
// reopened, and MAX_FAILURES such losses leave the plan for a person.

import type { Database } from "bun:sqlite";
import { planReview, shape as protoShape } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { isKind, StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import type { By, Request } from "./work.ts";
import { requestTx } from "./work.ts";
import { loseLead } from "./work-plan-lead.ts";
import { livePlanLead } from "./work-plan-lead-run.ts";
import { findPlanReview, type PlanReview } from "./work-plan-review.ts";
import {
  callPerson,
  endAgain,
  nameOf,
  type PlanQuestion,
  type PlanReviewReply,
  type Settled,
} from "./work-plan-review-end.ts";
import { holdForPerson } from "./work-plan-review-limits.ts";
import { lineTx } from "./work-run-end.ts";
import { deviceTx } from "./work-runs.ts";
import { rule } from "./work-sender.ts";
import { lineOf, record } from "./work-shape.ts";
import { acceptPlan } from "./work-shape-plan.ts";
import { profileError, waitsForError } from "./work-shape-plan-check.ts";

/** What the lead says: approve, edit (the new spec and the plan, JSON), a question, or that it failed. */
export type PlanLeadEnd =
  | { kind: "approve"; why: string }
  | { kind: "edit"; why: string; spec: string; plan: string }
  | { kind: "person"; question: PlanQuestion }
  | { kind: "failed"; why: string };

const gone = () => new StoreError({ kind: "run_gone" });
const invalid = (message: string) => new StoreError({ kind: "invalid", message });

/** The plan of an edit as the JSON the draft keeps, or why it is not a plan. */
function checkedPlan(tx: Database, r: Request, end: { spec: string; plan: string }): string {
  let value: unknown;
  try {
    value = JSON.parse(end.plan);
  } catch {
    throw invalid("The plan is not JSON.");
  }
  const parsed = protoShape.PlanTicket.array().safeParse(value);
  if (!parsed.success) throw invalid("The plan is not a list of Tickets.");
  const problem = protoShape.shapeResultError({
    kind: "draft",
    spec: end.spec,
    assumptions: [],
    tickets: parsed.data,
  });
  if (problem !== undefined) throw invalid(problem);
  const plan = JSON.stringify(parsed.data);
  const profiles = tx
    .query<{ profiles: string }, [string]>(
      "SELECT profiles FROM work_shape_runs WHERE request_id=?1 AND state='done' ORDER BY request_rev DESC LIMIT 1",
    )
    .get(r.id)?.profiles;
  const bad =
    (profiles === undefined ? null : profileError(tx, plan, profiles)) ?? waitsForError(tx, plan);
  if (bad !== null) throw invalid(bad);
  return plan;
}

/**
 * Accept the plan as the lead (after it was edited, when `edit` is set): on a
 * refusal the draft is left for a person and nothing of the edit is kept.
 */
function accept(
  db: ProjectDb,
  tx: Database,
  r: Request,
  by: By,
  reply: PlanReviewReply,
  why: string,
  edit: { spec: string; plan: string } | null,
): Settled {
  const name = nameOf(tx, by.actor);
  tx.run("SAVEPOINT work_plan_lead");
  try {
    if (reply.post === null) throw rule("No line can be written for the plan.");
    if (edit !== null) {
      tx.query("UPDATE work_requests SET spec=?2, spec_rev=spec_rev+1 WHERE id=?1").run(
        r.id,
        edit.spec,
      );
      tx.query("UPDATE work_shapes SET plan=?2 WHERE request_id=?1").run(r.id, edit.plan);
    }
    const now = requestTx(tx, r.id) ?? r;
    acceptPlan(db, tx, now, by, reply.post, true);
    tx.query("UPDATE work_requests SET accepted_spec_rev=?2 WHERE id=?1").run(r.id, now.spec_rev);
    const how = edit === null ? "approved it" : "edited it and accepted it";
    const body = `${r.code}: The lead ${name} took the plan and ${how}. Building.`;
    const line = lineTx(db, tx, lineOf(reply.post, r.thread_id), body, reply.max);
    record(
      tx,
      now,
      "building",
      by,
      edit === null ? "plan_lead_approved" : "plan_lead_edited",
      `The lead ${name} took the plan and ${how}: ${why}`,
      line,
    );
    tx.run("RELEASE work_plan_lead");
    return { state: "building", waits: null };
  } catch (e) {
    tx.run("ROLLBACK TO work_plan_lead; RELEASE work_plan_lead");
    if (!(isKind(e, "work_rule") || isKind(e, "forbidden") || isKind(e, "not_found"))) throw e;
    const why2 = e instanceof StoreError ? e.message : String(e);
    holdForPerson(
      tx,
      r,
      by,
      `The lead ${name} took the plan, but it cannot be accepted now. ${why2} A person decides on this draft.`,
    );
    return { state: r.state, waits: "person" };
  }
}

/** The first rule the lead's result breaks, or null. */
function resultError(end: Exclude<PlanLeadEnd, { kind: "failed" }>): string | null {
  const as: planReview.PlanReviewResult =
    end.kind === "person"
      ? { kind: "person", question: end.question }
      : { kind: "approve", why: end.why };
  return planReview.planReviewError(as) ?? null;
}

/**
 * End lead round `id` (fence `fence`) as `end` says; the outcome (JSON), the
 * same on a repeat of the same key and digest. Another digest under the key is
 * refused (`idempotency_key_reused`), another key after the end is gone.
 */
export function workPlanLeadEnd(
  db: ProjectDb,
  id: string,
  fence: number,
  asked: By,
  reply: PlanReviewReply,
  end: PlanLeadEnd,
): string {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const by: By = { ...asked, now: clock(db) };
      const run: PlanReview | null = findPlanReview(tx, id);
      if (run === null || run.input !== "lead") throw gone();
      if (
        run.agent_id !== by.actor ||
        deviceTx(tx, by.actor, reply.session, by.now) !== run.device_id ||
        fence !== run.fence
      )
        throw gone();
      const saved = endAgain(tx, id, reply);
      if (saved !== null) return saved;
      const r = livePlanLead(tx, db, run, fence, by, reply.session);
      if (end.kind === "failed") {
        const person = loseLead(tx, id, by, "failed", end.why);
        const json = JSON.stringify({
          request_state: r.state,
          verdict: null,
          rev: requestTx(tx, r.id)?.rev ?? r.rev,
          waits: person ? "person" : "lead",
          why: end.why,
        });
        return json;
      }
      const problem = resultError(end);
      if (problem !== null) throw invalid(problem);
      let settled: Settled;
      let question: string | null = null;
      let reason: string;
      if (end.kind === "approve") {
        reason = end.why;
        settled = accept(db, tx, r, by, reply, end.why, null);
      } else if (end.kind === "edit") {
        reason = end.why;
        const plan = checkedPlan(tx, r, end);
        settled = accept(db, tx, r, by, reply, end.why, { spec: end.spec, plan });
      } else {
        reason = end.question.why;
        question = JSON.stringify(end.question);
        settled = callPerson(db, tx, r, by, reply, end.question, "lead");
      }
      const json = JSON.stringify({
        request_state: settled.state,
        verdict: end.kind,
        rev: requestTx(tx, r.id)?.rev ?? r.rev,
        waits: settled.waits,
        why: null,
      });
      tx.query(
        `UPDATE work_plan_reviews SET state='done',verdict=?2,reason=?3,question=?4,end_key=?5,
                end_digest=?6,outcome=?7,ended_at=?8 WHERE id=?1`,
      ).run(id, end.kind, reason, question, reply.key, reply.digest, json, by.now);
      return json;
    }),
  );
}
