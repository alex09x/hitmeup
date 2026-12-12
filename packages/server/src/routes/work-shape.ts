/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Shaping a Request (hitmeup-server routes/work_shape.rs, people.rs):
// - `POST /v1/projects/{p}/shape-runs/claim`: the Coordinator's session
//   takes the oldest Request waiting to be shaped, on the one repository
//   binding with a profile its machine allowed;
// - `POST …/shape-runs/{id}/renew` and `…/end` `{fence, key, shape | failed}`:
//   questions, or a draft spec and Ticket plan, or a failure;
// - `POST …/requests/{r}/answer` and `…/return`: a person answers a round of
//   questions, or returns a draft with a note.

import {
  ANSWERS_BYTES,
  ApiError,
  Answer as CommentAnswer,
  delegation,
  oneLine,
  shape as protoShape,
  RouteShape,
  routeError,
  SHAPE_BYTES,
  ulid,
} from "@hitmeup/proto";
import { isKind, StoreError } from "@hitmeup/store";
import { PROJECT_PAUSED_WHY, projectPause } from "@hitmeup/store/src/project/pause.ts";
import type { Post, Request } from "@hitmeup/store/src/project/work.ts";
import { workRequest } from "@hitmeup/store/src/project/work.ts";
import { workAskOrigin } from "@hitmeup/store/src/project/work-ask.ts";
import { workCommentHandoff } from "@hitmeup/store/src/project/work-comments.ts";
import { workInbound } from "@hitmeup/store/src/project/work-delegate.ts";
import { workKeepRoute } from "@hitmeup/store/src/project/work-run-route.ts";
import { workProfiles, workRepos } from "@hitmeup/store/src/project/work-setup.ts";
import { ROLE, workShape, workShapePending } from "@hitmeup/store/src/project/work-shape.ts";
import { workShapeMay } from "@hitmeup/store/src/project/work-shape-ask.ts";
import {
  type ClaimedShape,
  LEASE_MS,
  workShapeClaim,
  workShapeClaimAgain,
  workShapeRenew,
  workShapeRun,
  workShapeRunner,
} from "@hitmeup/store/src/project/work-shape-attempts.ts";
import {
  type ShapeEnd,
  workShapeAnswer,
  workShapeEnd,
  workShapeReturn,
} from "@hitmeup/store/src/project/work-shape-outcome.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { checkPost } from "../messaging/rights.ts";
import type { InProject } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import { askOfRequest } from "../work/ask-handoff.ts";
import { bounded, by, cut, NOTE_MAX, request, rule, seen } from "../work/core.ts";
import { shapeData } from "../work/delegation.ts";
import { maintain } from "../work/queue.ts";
import { rulesBlock } from "../work/rules.ts";
import { runLimit } from "../work/run-limit.ts";
import { sha } from "../work/runs-core.ts";
import { expire, optionalPost, post, questionText, threadQuestions } from "../work/shape.ts";
import { idle } from "../work/source.ts";
import { name as shownName, words } from "../work/view.ts";
import { inProjectAs } from "./reading.ts";
import { whole } from "./work-requests.ts";
import { ClaimReq, claimReceipt, receipt } from "./work-run-input.ts";

function session(ip: InProject): string {
  if (ip.me.kind !== "agent" || ip.session_id === null) throw ApiError.scopeForbidden();
  return ip.session_id;
}

const parse = (v: string | null): unknown => (v === null ? null : JSON.parse(v));

function handoff(ip: InProject, snap: ClaimedShape, now: number) {
  const { run, request: r, shape: s } = snap;
  // A claim belongs to a device; a newer session can have a narrower token. Its rights are checked again.
  const found = seen(ip, r);
  if (found === null) throw ApiError.addressNotFound("the Shape Run's Request");
  checkPost(ip, found[1]);
  const ask = askOfRequest(ip.db, r.id);
  return {
    ...runLimit(ip, "planner"),
    ...(ask === null ? {} : { ask }),
    comments: workCommentHandoff(ip.db, run.id),
    run: {
      id: run.id,
      fence: run.request_rev,
      purpose: "shape",
      lease_ms: LEASE_MS,
      lease_remaining_ms: Math.max(run.lease_until - now, 0),
    },
    request: { name: r.code, code: r.code, ...words(r, false), spec: r.spec },
    delegation: shapeData(ip.db, r),
    repo: { name: run.repo, url: run.url, base: run.base },
    profiles: parse(run.profiles),
    shape: {
      round: s.round,
      questions: parse(s.questions),
      answers: parse(s.answers),
      feedback: s.feedback,
      returns: s.returns,
      reply: s.reply,
      previous_refusal: s.why,
      previous_plan: parse(s.plan),
      ...workShapeMay(ip.db, r.id),
    },
    ...rulesBlock(ip.db),
  };
}

const denied = new Set(["scope.forbidden", "scope.owner_lacks_rights"]);

/** `POST /v1/projects/{p}/shape-runs/claim`. */
export async function claim(c: Context, st: AppState): Promise<Response> {
  const replayOnly = c.req.query("replay_only") === "true";
  const req = await jsonBody(c, ClaimReq);
  const digest = claimReceipt(req);
  const machine =
    req.machine === undefined || req.machine === null
      ? null
      : bounded(req.machine, 64, "machine", false);
  const limits = st.msgLimits;
  const ip = inProjectAs(c, st);
  const now = stNow(st);
  const sess = session(ip);
  if (!ip.me.roles.includes(ROLE)) throw ApiError.scopeForbidden();
  const asked = by(ip, now);
  workShapeRunner(ip.db, asked, sess);
  const before = workShapeClaimAgain(ip.db, asked, sess, req.key, digest);
  if (before !== null) return c.json(handoff(ip, before, now));
  if (replayOnly) return c.json({ run: null });
  if (projectPause(ip.db) !== null) return c.json({ run: null, why: PROJECT_PAUSED_WHY });
  if (
    maintain(ip.project.id, "expire shape runs", () => expire(ip.project, ip.db, limits, now)) !== 0
  ) {
    notify(st.hub, ip.project.id);
  }
  const repos = workRepos(ip.db);
  const profiles = workProfiles(ip.db);
  const id = ulid();
  let why: string | null = null;
  for (const r0 of workShapePending(ip.db)) {
    const s = seen(ip, r0);
    if (s === null) continue;
    const [r, chat] = s;
    const peer = workInbound(ip.db, r.id);
    if (peer !== null) {
      why = delegation.CONSENT_REQUIRED;
      continue;
    }
    const [repo] = repos;
    if (repos.length !== 1 || repo === undefined) {
      why = "The Coordinator needs exactly one repository binding.";
      continue;
    }
    const allowed = profiles
      .filter(
        (p) =>
          p.repo === repo.name &&
          req.allowed.some(
            (a) =>
              a.repo === repo.name &&
              a.url === repo.url &&
              a.base === repo.base &&
              a.profile === p.name &&
              a.rev === p.rev &&
              a.sha256 === p.sha256,
          ),
      )
      .map((p) => ({ name: p.name, rev: p.rev, sha256: p.sha256 }));
    if (allowed.length === 0) {
      why = "This Coordinator needs local approval for the repository and a current profile.";
      continue;
    }
    let line: Post;
    try {
      line = post(ip, r, chat, `${r.code}: Coordinator took a Shape Run.`, limits, now);
    } catch (e) {
      if (e instanceof ApiError && denied.has(e.code)) continue;
      throw e;
    }
    const ask = {
      id,
      key: req.key,
      digest,
      session: sess,
      machine,
      provider: req.provider ?? null,
      binding: {
        repo: repo.name,
        url: repo.url,
        base: repo.base,
        profiles: JSON.stringify(allowed),
      },
      contained: req.contained,
    };
    try {
      const made = workShapeClaim(ip.db, r.id, r.rev, asked, ask, line);
      if (made !== null) {
        notify(st.hub, ip.project.id);
        return c.json(handoff(ip, made, now));
      }
    } catch (e) {
      if (!isKind(e, "stale")) throw e;
    }
  }
  idle(ip, sess, "shape", machine, req.provider ?? null);
  return c.json({ run: null, why });
}

/** `POST /v1/projects/{p}/shape-runs/{id}/renew`. */
export async function renew(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, z.object({ fence: z.number().int() }));
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const until = workShapeRenew(
    ip.db,
    (c.req.param("id") ?? "").toUpperCase(),
    req.fence,
    by(ip, now),
    session(ip),
  );
  return c.json({ lease_until: until });
}

const Done = z.object({
  comment_answers: z.array(CommentAnswer).default(() => []),
  fence: z.number().int(),
  key: z.string(),
  shape: z.object({ base_sha: z.string(), result: protoShape.ShapeResultShape }).nullish(),
  failed: z.string().nullish(),
  /** How the machine chose the model (display data). */
  route: RouteShape.nullish(),
  /** The Run's report from its machine: each knowledge-base entry of the rules that is missing, and why. */
  report: z.string().nullish(),
});

/** The longest report kept with a Shape Run (characters), as for a Run. */
const REPORT_MAX = 8000;

/** `POST /v1/projects/{p}/shape-runs/{id}/end`. */
export async function end(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(
    c,
    Done,
    SHAPE_BYTES + ANSWERS_BYTES + 4 * REPORT_MAX + st.msgLimits.envelopeBytes,
  );
  const wire: Record<string, unknown> = {
    fence: req.fence,
    key: req.key,
    shape: req.shape ?? null,
    failed: req.failed ?? null,
  };
  if (req.comment_answers.length > 0) wire.comment_answers = req.comment_answers;
  if (req.route !== undefined && req.route !== null) wire.route = req.route;
  const trimmed = req.report?.trim() ?? "";
  // Only a report that is there is part of the receipt: an end without one keeps its old digest.
  if (trimmed !== "") wire.report = trimmed;
  const digest = receipt(req.key, wire);
  const hasShape = req.shape !== undefined && req.shape !== null;
  if (hasShape === (req.failed !== undefined && req.failed !== null))
    throw invalid("Give one of shape or failed.");
  let route: string | null = null;
  if (req.route !== undefined && req.route !== null) {
    const bad = routeError(req.route);
    if (bad !== undefined) throw invalid(bad);
    route = JSON.stringify(req.route);
  }
  const limits = st.msgLimits;
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const id = (c.req.param("id") ?? "").toUpperCase();
  const run = workShapeRun(ip.db, id);
  if (run === null || run.agent_id !== ip.me.id) throw new StoreError({ kind: "run_gone" });
  const r = workRequest(ip.db, run.request_id);
  if (r === null) throw new StoreError({ kind: "run_gone" });
  const reply = {
    answers: req.comment_answers,
    key: req.key,
    digest,
    session: session(ip),
    post: optionalPost(ip, r, limits, now),
    max: limits.bodyChars,
    report: trimmed === "" ? null : cut(trimmed, REPORT_MAX),
  };
  let outcome: ShapeEnd;
  if (req.shape !== undefined && req.shape !== null) {
    const result = req.shape.result;
    const why = protoShape.shapeResultError(result);
    if (why !== undefined)
      outcome = result.kind === "draft" ? { kind: "rejected", why } : { kind: "failed", why };
    else if (result.kind === "answer") {
      outcome = {
        kind: "answer",
        text: result.text.trim(),
        author: shownName(ip.db, ip.me.id) ?? ip.me.name,
        project: ip.project.name,
      };
    } else {
      const base = sha(req.shape.base_sha, "base_sha");
      outcome =
        result.kind === "questions"
          ? {
              kind: "questions",
              base,
              questions: JSON.stringify(result.questions),
              lines: result.questions.map((q, i) =>
                questionText(r.code, i + 1, q, limits.bodyChars),
              ),
              ...(workAskOrigin(ip.db, r.id) === null
                ? {}
                : {
                    thread: {
                      text: threadQuestions(result.questions),
                      author: shownName(ip.db, ip.me.id) ?? ip.me.name,
                      project: ip.project.name,
                    },
                  }),
            }
          : {
              kind: "draft",
              base,
              spec: protoShape.specText(result.spec, result.assumptions),
              plan: JSON.stringify(result.tickets),
            };
    }
  } else {
    outcome = { kind: "failed", why: cut(oneLine(req.failed ?? "The shape failed."), 300) };
  }
  const saved = workShapeEnd(ip.db, id, req.fence, by(ip, now), reply, outcome);
  // Kept only once the end itself was accepted for this device.
  if (route !== null) workKeepRoute(ip.db, id, route);
  notify(st.hub, ip.project.id);
  return c.json(JSON.parse(saved));
}

export function person(ip: InProject, r: Request, rev: number): void {
  if (ip.me.kind !== "human") throw ApiError.scopeForbidden();
  if (r.rev !== rev) throw new StoreError({ kind: "stale", rev: r.rev });
}

/** `POST /v1/projects/{p}/requests/{r}/answer`. */
export async function answer(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, protoShape.Answer);
  const limits = st.msgLimits;
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const [r, chat] = request(ip, c.req.param("r") ?? "");
  person(ip, r, req.if_rev);
  const s = workShape(ip.db, r.id);
  if (s === null || s.status !== "questions" || s.round !== req.round) {
    throw rule("This question round is no longer pending.");
  }
  const qs = JSON.parse(s.questions ?? "[]") as protoShape.Question[];
  const choices = protoShape.resolveAnswer(req, qs);
  if (typeof choices === "string") throw invalid(choices);
  const label = choices.map((n, i) => `${i + 1}${String.fromCharCode(96 + n)}`).join(", ");
  const body = `${r.code}: Answered round ${req.round}. ${label}. The Coordinator can draft the spec and plan.`;
  const line = post(ip, r, chat, body, limits, now);
  workShapeAnswer(ip.db, r.id, req.if_rev, req.round, JSON.stringify(choices), by(ip, now), line);
  notify(st.hub, ip.project.id);
  return c.json(whole(ip, r.id));
}

/** `POST /v1/projects/{p}/requests/{r}/return`. */
export async function returnDraft(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, z.object({ if_rev: z.number().int(), note: z.string() }));
  const limits = st.msgLimits;
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const [r, chat] = request(ip, c.req.param("r") ?? "");
  person(ip, r, req.if_rev);
  const note = bounded(req.note, NOTE_MAX, "note", false);
  const line = post(
    ip,
    r,
    chat,
    `${r.code}: Draft returned to the Coordinator. ${note}`,
    limits,
    now,
  );
  workShapeReturn(ip.db, r.id, req.if_rev, note, by(ip, now), line);
  notify(st.hub, ip.project.id);
  return c.json(whole(ip, r.id));
}
