/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead round of a plan review (no Rust counterpart). When the reviewer's
// returns reach `plan_review_rounds` the draft goes to the lead:
// - `POST /v1/projects/{p}/plan-leads/claim`: a session of a runner with the
//   coordinator role takes the oldest open lead round; the reply carries what
//   the lead decides on (the Request text, the answers, the spec, the plan,
//   every earlier remark of the reviews, and the person decisions);
// - `POST …/plan-leads/{id}/renew` `{fence}` and `…/end`
//   `{fence, key, lead | failed}`: approve, edit (the full spec and Tickets)
//   or call a person; or a failure. A lease that is not renewed expires in the
//   sweep with the plan reviews (expirePlanReviews).

import { ApiError, planReview, SHAPE_BYTES, ulid } from "@hitmeup/proto";
import { isKind, StoreError } from "@hitmeup/store";
import { PROJECT_PAUSED_WHY, projectPause } from "@hitmeup/store/src/project/pause.ts";
import { workRequest } from "@hitmeup/store/src/project/work.ts";
import { workPlanRemarks } from "@hitmeup/store/src/project/work-plan-lead.ts";
import {
  type PlanLeadEnd,
  workPlanLeadEnd,
} from "@hitmeup/store/src/project/work-plan-lead-end.ts";
import {
  workPlanLeadClaim,
  workPlanLeadClaimAgain,
  workPlanLeadPending,
  workPlanLeadRenew,
} from "@hitmeup/store/src/project/work-plan-lead-run.ts";
import {
  type ClaimedPlanReview,
  PLAN_REVIEW_LEASE_MS,
  workPlanReview,
} from "@hitmeup/store/src/project/work-plan-review.ts";
import { ROLE } from "@hitmeup/store/src/project/work-shape.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { checkPost } from "../messaging/rights.ts";
import type { InProject } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import { bounded, by, cut, seen } from "../work/core.ts";
import { maintain } from "../work/queue.ts";
import { rulesBlock } from "../work/rules.ts";
import { runLimit } from "../work/run-limit.ts";
import { expirePlanReviews, optionalPost } from "../work/shape.ts";
import { idle } from "../work/source.ts";
import { name as shownName, words } from "../work/view.ts";
import { inProjectAs } from "./reading.ts";
import { decisions } from "./work-plan-review.ts";
import { ClaimReq, claimReceipt, receipt } from "./work-run-input.ts";

function session(ip: InProject): string {
  if (ip.me.kind !== "agent" || ip.session_id === null) throw ApiError.scopeForbidden();
  return ip.session_id;
}

const parse = (v: string | null): unknown => (v === null ? null : JSON.parse(v));

/** Every remark of the Request's earlier reviews, oldest first: the round, who, the text. */
function remarks(ip: InProject, id: string) {
  return workPlanRemarks(ip.db, id).map((m) => ({
    round: m.round,
    by: m.agent_id === null ? null : (shownName(ip.db, m.agent_id) ?? m.agent_id),
    remarks: m.remarks,
    at: m.at,
  }));
}

function handoff(ip: InProject, snap: ClaimedPlanReview, now: number) {
  const { review, request: r, shape: s } = snap;
  // A claim belongs to a device; a newer session can have a narrower token. Its rights are checked again.
  const found = seen(ip, r);
  if (found === null) throw ApiError.addressNotFound("the plan lead round's Request");
  checkPost(ip, found[1]);
  return {
    ...runLimit(ip, "planner"),
    run: {
      id: review.id,
      fence: review.fence,
      purpose: "plan_lead",
      round: review.round,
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
    // Every remark the reviews returned the plan with, and the planner's latest feedback.
    remarks: remarks(ip, r.id),
    feedback: s.feedback,
    decisions: decisions(ip, r.id),
    ...rulesBlock(ip.db),
  };
}

/** `POST /v1/projects/{p}/plan-leads/claim`. */
export async function claim(c: Context, st: AppState): Promise<Response> {
  const replayOnly = c.req.query("replay_only") === "true";
  const req = await jsonBody(c, ClaimReq);
  const digest = claimReceipt(req);
  const machine =
    req.machine === undefined || req.machine === null
      ? null
      : bounded(req.machine, 64, "machine", false);
  const ip = inProjectAs(c, st);
  const now = stNow(st);
  const sess = session(ip);
  if (!ip.me.roles.includes(ROLE)) throw ApiError.scopeForbidden();
  const asked = by(ip, now);
  const before = workPlanLeadClaimAgain(ip.db, asked, sess, req.key, digest);
  if (before !== null) return c.json(handoff(ip, before, now));
  if (replayOnly) return c.json({ run: null });
  if (projectPause(ip.db) !== null) return c.json({ run: null, why: PROJECT_PAUSED_WHY });
  const expired = maintain(ip.project.id, "expire plan reviews", () =>
    expirePlanReviews(ip.project, ip.db, st.msgLimits, now),
  );
  if (expired !== 0) notify(st.hub, ip.project.id);
  const id = ulid();
  for (const open of workPlanLeadPending(ip.db)) {
    const r = workRequest(ip.db, open.request_id);
    if (r === null || seen(ip, r) === null) continue;
    try {
      const made = workPlanLeadClaim(ip.db, open.id, asked, {
        id,
        key: req.key,
        digest,
        session: sess,
      });
      if (made !== null) {
        notify(st.hub, ip.project.id);
        return c.json(handoff(ip, made, now));
      }
    } catch (e) {
      // Moved meanwhile: the next one.
      if (isKind(e, "stale") || isKind(e, "run_gone")) continue;
      throw e;
    }
  }
  idle(ip, sess, "plan_lead", machine, req.provider ?? null);
  return c.json({ run: null });
}

/** `POST /v1/projects/{p}/plan-leads/{id}/renew`. */
export async function renew(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, z.object({ fence: z.number().int() }));
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const until = workPlanLeadRenew(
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
  lead: planReview.PlanLeadResultShape.nullish(),
  failed: z.string().nullish(),
});

/** The store's end of the lead's result `lead`; a result that breaks a rule is refused. */
function ended(lead: planReview.PlanLeadResult): PlanLeadEnd {
  const problem = planReview.planLeadError(lead);
  if (problem !== undefined) throw invalid(problem);
  if (lead.kind === "edit")
    return { kind: "edit", why: lead.why, spec: lead.spec, plan: JSON.stringify(lead.tickets) };
  return lead;
}

/** `POST /v1/projects/{p}/plan-leads/{id}/end`. */
export async function end(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Done, SHAPE_BYTES + st.msgLimits.envelopeBytes);
  const given = (v: unknown) => v !== undefined && v !== null;
  if ([req.lead, req.failed].filter(given).length !== 1)
    throw invalid("Give one of lead or failed.");
  const digest = receipt(req.key, {
    fence: req.fence,
    key: req.key,
    lead: req.lead ?? null,
    failed: req.failed ?? null,
  });
  const limits = st.msgLimits;
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const id = (c.req.param("id") ?? "").toUpperCase();
  const run = workPlanReview(ip.db, id);
  if (run === null || run.input !== "lead" || run.agent_id !== ip.me.id)
    throw new StoreError({ kind: "run_gone" });
  const r = workRequest(ip.db, run.request_id);
  if (r === null) throw new StoreError({ kind: "run_gone" });
  const outcome: PlanLeadEnd =
    req.lead !== undefined && req.lead !== null
      ? ended(req.lead)
      : { kind: "failed", why: cut(req.failed ?? "The lead round failed.", 300) };
  const saved = workPlanLeadEnd(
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
    },
    outcome,
  );
  notify(st.hub, ip.project.id);
  return c.json(JSON.parse(saved));
}
