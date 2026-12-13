/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The plan review of a Request's draft (no Rust counterpart):
// - `POST /v1/projects/{p}/plan-reviews/claim`: a reviewer agent's session
//   takes the oldest draft waiting for a review; the reply carries what it
//   judges (the Request text, the answers, the spec, the plan, the rules and
//   the Request's earlier person decisions);
// - `POST …/plan-reviews/{id}/renew` and `…/end` `{fence, key, review | failed}`:
//   approve, return with remarks, or call a person; or a failure;
// - `POST …/requests/{r}/plan-decision`: a person decides the question of a
//   plan review: picks an option, or returns the draft with a note.

import {
  ApiError,
  DEFAULT_LIMITS,
  planReview,
  type questionReview,
  REVIEW_ROUTING_BYTES,
  Route,
  reviewSelection,
  SHAPE_BYTES,
  ulid,
} from "@hitmeup/proto";
import { isKind, StoreError } from "@hitmeup/store";
import { PROJECT_PAUSED_WHY, projectPause } from "@hitmeup/store/src/project/pause.ts";
import { workLog, workRequest } from "@hitmeup/store/src/project/work.ts";
import {
  type ClaimedPlanReview,
  PLAN_REVIEW_LEASE_MS,
  workPlanner,
  workPlanReview,
  workPlanReviewClaim,
  workPlanReviewClaimAgain,
  workPlanReviewPending,
  workPlanReviewRenew,
} from "@hitmeup/store/src/project/work-plan-review.ts";
import {
  type PlanReviewEnd,
  workPlanDecide,
  workPlanReviewEnd,
} from "@hitmeup/store/src/project/work-plan-review-end.ts";
import { ROLE_REVIEWER } from "@hitmeup/store/src/project/work-run-assignment.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { checkPost } from "../messaging/rights.ts";
import type { InProject } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import { bounded, by, cut, NOTE_MAX, request, seen } from "../work/core.ts";
import { planReviewOrigin } from "../work/plan-review-origin.ts";
import { maintain } from "../work/queue.ts";
import { rulesBlock } from "../work/rules.ts";
import { runLimit } from "../work/run-limit.ts";
import { expirePlanReviews, optionalPost, post } from "../work/shape.ts";
import { idle } from "../work/source.ts";
import { name as shownName, words } from "../work/view.ts";
import { inProjectAs } from "./reading.ts";
import { whole } from "./work-requests.ts";
import { ClaimReq, claimReceipt, receipt } from "./work-run-input.ts";
import { person } from "./work-shape.ts";

function session(ip: InProject): string {
  if (ip.me.kind !== "agent" || ip.session_id === null) throw ApiError.scopeForbidden();
  return ip.session_id;
}

const parse = (v: string | null): unknown => (v === null ? null : JSON.parse(v));

/** The ops of a Request's journal that are a person's decisions about its draft. */
const DECISIONS = new Set(["shape_return", "plan_decided", "plan_decision_return"]);
/** The most earlier decisions a hand-off carries. */
const DECISIONS_MAX = 20;

/** The earlier decisions of a person on the Request, oldest first: who, what they said, and when. */
export function decisions(ip: InProject, id: string) {
  return workLog(ip.db, id)
    .filter((e) => DECISIONS.has(e.op))
    .slice(-DECISIONS_MAX)
    .map((e) => ({
      op: e.op,
      by: shownName(ip.db, e.actor_id) ?? e.actor_id,
      note: e.note,
      at: e.created_at,
    }));
}

function handoff(ip: InProject, snap: ClaimedPlanReview, now: number) {
  const { review, request: r, shape: s } = snap;
  // A claim belongs to a device; a newer session can have a narrower token. Its rights are checked again.
  const found = seen(ip, r);
  if (found === null) throw ApiError.addressNotFound("the plan review's Request");
  checkPost(ip, found[1]);
  const origin = review.input === "plan" ? planReviewOrigin(ip, r) : undefined;
  return {
    ...runLimit(ip, "reviewer"),
    run: {
      id: review.id,
      fence: review.fence,
      purpose: "plan_review",
      round: review.round,
      // What the Run reads: the draft `plan`, or the `questions` of the planner's round.
      input: review.input,
      spec_rev: review.spec_rev,
      lease_ms: PLAN_REVIEW_LEASE_MS,
      lease_remaining_ms: Math.max(review.lease_until - now, 0),
    },
    request: { name: r.code, code: r.code, ...words(r, false), spec: r.spec },
    shape: {
      round: s.round,
      questions: parse(s.questions),
      answers: parse(s.answers),
      plan: parse(s.plan),
    },
    // The family of the agent that wrote the draft; null when unknown (the key stays).
    planner: {
      family: (origin?.family ?? workPlanner(ip.db, r.id)?.family)?.trim() || null,
      ...(origin?.model == null ? {} : { model: origin.model }),
    },
    ...(origin === undefined ? {} : { review_ready_at: origin.ready_at }),
    decisions: decisions(ip, r.id),
    // The planner's feedback (the remarks of the previous round), null in round 1.
    feedback: s.feedback,
    ...rulesBlock(ip.db),
  };
}

/** `POST /v1/projects/{p}/plan-reviews/claim`. */
export async function claim(c: Context, st: AppState): Promise<Response> {
  const replayOnly = c.req.query("replay_only") === "true";
  const req = await jsonBody(c, ClaimReq, DEFAULT_LIMITS.envelopeBytes + REVIEW_ROUTING_BYTES);
  const digest = claimReceipt(req);
  const machine =
    req.machine === undefined || req.machine === null
      ? null
      : bounded(req.machine, 64, "machine", false);
  const ip = inProjectAs(c, st);
  const now = stNow(st);
  const sess = session(ip);
  if (!ip.me.roles.includes(ROLE_REVIEWER)) throw ApiError.scopeForbidden();
  const asked = by(ip, now);
  const before = workPlanReviewClaimAgain(ip.db, asked, sess, req.key, digest);
  if (before !== null) return c.json(handoff(ip, before, now));
  if (replayOnly) return c.json({ run: null });
  if (projectPause(ip.db) !== null) return c.json({ run: null, why: PROJECT_PAUSED_WHY });
  const expired = maintain(ip.project.id, "expire plan reviews", () =>
    expirePlanReviews(ip.project, ip.db, st.msgLimits, now),
  );
  if (expired !== 0) notify(st.hub, ip.project.id);
  const id = ulid();
  let why: string | undefined;
  let refused: StoreError | null = null;
  for (const r0 of workPlanReviewPending(ip.db)) {
    if (seen(ip, r0) === null) continue;
    try {
      const origin = req.review_routing === undefined ? undefined : planReviewOrigin(ip, r0);
      const selection =
        origin === undefined || req.review_routing === undefined
          ? undefined
          : reviewSelection(req.review_routing, origin, now);
      if (selection?.why !== undefined) {
        why ??= `${r0.code}: the plan review waits for ${selection.why}`;
        continue;
      }
      const made = workPlanReviewClaim(ip.db, r0.id, r0.rev, asked, {
        id,
        key: req.key,
        digest,
        session: sess,
        catalog_review: selection !== undefined,
      });
      if (made !== null) {
        notify(st.hub, ip.project.id);
        return c.json(handoff(ip, made, now));
      }
    } catch (e) {
      // Moved meanwhile: the next one. A refusal of the review policy is kept, and said if nothing else is taken.
      if (isKind(e, "stale")) continue;
      if (isKind(e, "work_rule") && e instanceof StoreError) {
        refused ??= e;
        continue;
      }
      throw e;
    }
  }
  if (refused !== null) throw refused;
  idle(ip, sess, "plan_review", machine, req.provider ?? null);
  return c.json({ run: null, ...(why === undefined ? {} : { why }) });
}

/** `POST /v1/projects/{p}/plan-reviews/{id}/renew`. */
export async function renew(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, z.object({ fence: z.number().int() }));
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const until = workPlanReviewRenew(
    ip.db,
    (c.req.param("id") ?? "").toUpperCase(),
    req.fence,
    by(ip, now),
    session(ip),
  );
  return c.json({ lease_until: until });
}

const Done = z.object({
  fence: z.number().int(),
  key: z.string(),
  review: planReview.PlanReviewResultShape.nullish(),
  // The result of a question review; the store reads it against the round's questions.
  question_review: z.unknown().optional(),
  failed: z.string().nullish(),
  route: Route.nullish(),
});

/** `POST /v1/projects/{p}/plan-reviews/{id}/end`. */
export async function end(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Done, SHAPE_BYTES + st.msgLimits.envelopeBytes);
  const given = (v: unknown) => v !== undefined && v !== null;
  if ([req.review, req.question_review, req.failed].filter(given).length !== 1)
    throw invalid("Give one of review, question_review or failed.");
  const digest = receipt(req.key, {
    fence: req.fence,
    key: req.key,
    review: req.review ?? null,
    question_review: req.question_review ?? null,
    failed: req.failed ?? null,
    ...(req.route == null ? {} : { route: req.route }),
  });
  const limits = st.msgLimits;
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const id = (c.req.param("id") ?? "").toUpperCase();
  const run = workPlanReview(ip.db, id);
  if (run === null || run.agent_id !== ip.me.id) throw new StoreError({ kind: "run_gone" });
  const r = workRequest(ip.db, run.request_id);
  if (r === null) throw new StoreError({ kind: "run_gone" });
  let outcome: PlanReviewEnd;
  if (given(req.review)) outcome = req.review as planReview.PlanReviewResult;
  // An unreadable result is not refused here: the store ends the Run as failed and sends the round to a person.
  else if (given(req.question_review))
    outcome = {
      kind: "answers",
      result: req.question_review as questionReview.QuestionReviewResult,
    };
  else outcome = { kind: "failed", why: cut(req.failed ?? "The plan review failed.", 300) };
  const saved = workPlanReviewEnd(
    ip.db,
    id,
    req.fence,
    by(ip, now),
    {
      key: req.key,
      digest,
      session: session(ip),
      post: optionalPost(ip, r, limits, now),
      max: limits.bodyChars,
      route: req.route == null ? null : JSON.stringify(req.route),
    },
    outcome,
  );
  notify(st.hub, ip.project.id);
  return c.json(JSON.parse(saved));
}

/** `POST /v1/projects/{p}/requests/{r}/plan-decision`. */
export async function decide(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, planReview.PlanDecision);
  const limits = st.msgLimits;
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const [r, chat] = request(ip, c.req.param("r") ?? "");
  person(ip, r, req.if_rev);
  const choice =
    req.kind === "pick"
      ? ({ kind: "pick", option: req.option } as const)
      : ({
          kind: "return",
          note: bounded(req.note, NOTE_MAX, "note", false),
          ...(req.option === undefined ? {} : { option: req.option }),
        } as const);
  const line = post(ip, r, chat, `${r.code}: A person decided the plan question.`, limits, now);
  workPlanDecide(ip.db, r.id, req.if_rev, choice, by(ip, now), line, limits.bodyChars);
  notify(st.hub, ip.project.id);
  return c.json(whole(ip, r.id));
}
