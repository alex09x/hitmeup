/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end of a Run, and what its agent does meanwhile
// (hitmeup-server routes/work_run_finish.rs, work_run_activity.rs):
// - `POST …/runs/{id}/end`
//   `{fence, key, result | review | ask | failed | unchanged | already_done, report}`:
//   the Runner's facts end the Run; `report` is its agent's words, kept as
//   words;
// - `POST …/runs/{id}/activity` and `…/shape-runs/{id}/activity`
//   `{fence, source?, route?, entries, usage?}`: what the agent of a live Run
//   is doing, from the device that holds it. The first route sent is kept;
//   the last usage (tokens and cost of the session) replaces the one before.

import {
  ApiError,
  activity,
  leadReason,
  RouteShape,
  review,
  routeError,
  routeSummary,
  usage,
  work,
} from "@hitmeup/proto";
import { StoreError } from "@hitmeup/store";
import { workTicketById } from "@hitmeup/store/src/project/work.ts";
import { workInbound } from "@hitmeup/store/src/project/work-delegate.ts";
import { workRunReportActivity } from "@hitmeup/store/src/project/work-run-activity.ts";
import { workEndRun } from "@hitmeup/store/src/project/work-run-end.ts";
import type { End } from "@hitmeup/store/src/project/work-run-route.ts";
import { workEndAgain } from "@hitmeup/store/src/project/work-run-route.ts";
import { type Run, runRole, workRun } from "@hitmeup/store/src/project/work-runs.ts";
import { workProfile } from "@hitmeup/store/src/project/work-setup.ts";
import { workShapeReportActivity } from "@hitmeup/store/src/project/work-shape-activity.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { chatBy } from "../messaging/chat.ts";
import type { InProject } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import { cut, line } from "../work/core.ts";
import { previous, run as runView } from "../work/handoff.ts";
import { admit, maintain } from "../work/queue.ts";
import {
  conflicted,
  facts as factsOf,
  green,
  owedEvidence,
  resultRef,
  reviewSummary,
  sha,
  short,
  stuck,
} from "../work/runs-core.ts";
import { inProjectAs } from "./reading.ts";
import { EndReq, endReceipt } from "./work-run-input.ts";
import { runner } from "./work-runs.ts";

/** The longest report of an agent kept with a Run (characters). */
const REPORT_MAX = 8000;

/** The answer to an end: the Run, and what the end did to its Ticket then. */
function ended(ip: InProject, r: Run) {
  let did: Record<string, unknown> = {};
  try {
    did = (r.outcome === null ? {} : JSON.parse(r.outcome)) ?? {};
  } catch {
    did = {};
  }
  return { run: runView(ip, r), ticket_state: did.ticket_state ?? null, waits: did.waits ?? null };
}

const denied = new Set(["scope.forbidden", "scope.owner_lacks_rights"]);

/** `POST /v1/projects/{p}/runs/{id}/end`. */
export async function end(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(
    c,
    EndReq,
    review.VERDICT_BYTES +
      1024 * 1024 +
      review.CONFLICT_EVIDENCE_BYTES +
      st.msgLimits.envelopeBytes,
  );
  const digest = endReceipt(req);
  const ip = inProjectAs(c, st);
  const limits = st.msgLimits;
  const now = stNow(st);
  const [session, by] = runner(ip, now);
  const id = (c.req.param("id") ?? "").toUpperCase();
  const missing = () => ApiError.addressNotFound(`run ${id}`);
  const run = workRun(ip.db, id);
  if (run === null || run.agent_id !== ip.me.id) throw missing();
  // A repeat of an end that was taken: answered as then, before anything only a new end needs.
  const trimmed = req.report?.trim() ?? "";
  const report = trimmed === "" ? null : cut(trimmed, REPORT_MAX);
  const route = req.route === undefined || req.route === null ? null : JSON.stringify(req.route);
  const said = {
    route,
    key: req.key,
    digest,
    session_id: session,
    report,
    answers: req.comment_answers,
  };
  if (workEndAgain(ip.db, run, req.fence, said, by)) return c.json(ended(ip, run));
  if (!ip.me.roles.includes(runRole(run))) throw ApiError.scopeForbidden();
  const t = workTicketById(ip.db, run.ticket_id);
  if (t === null) throw missing();
  const chat = chatBy(ip, "group", t.chat_id);
  const name = work.ticketName(t.code, t.n);
  const run8 = short(run.id);
  // What the facts say, counted here.
  let body: string;
  let what: string;
  let e: End;
  if (req.result !== undefined && req.result !== null) {
    const r = req.result;
    const profile = workProfile(ip.db, run.profile, run.profile_rev);
    if (profile === null) throw new Error("a run without its profile");
    const isGreen = green(r.checks, profile.checks);
    if (r.ref !== (run.ref_name ?? resultRef(t, run.id)))
      throw invalid("`ref` is not the ref this Run was handed.");
    const sums = [sha(r.base_sha, "base_sha"), sha(r.head_sha, "head_sha")] as const;
    // Evidence a review already settled is not owed again: only what is still owed must be covered.
    const before = previous(ip, t, run);
    const owed = before !== null && conflicted(owedEvidence(ip.db, t.id, before)) ? before : null;
    const facts = factsOf(r.checks, r.conflicts, owed, r.test_scope, r.format_fix);
    const passed = r.checks.filter((x) => x.exit === 0 && !x.skipped).length;
    what =
      r.checks.length === 0
        ? `Run ${run8}: no checks in its profile, at ${short(sums[1])}.`
        : `Run ${run8}: ${passed} of ${r.checks.length} checks passed at ${short(sums[1])}.`;
    const toReview =
      isGreen ||
      (run.purpose !== "verify" &&
        workInbound(ip.db, t.request_id) === null &&
        review.requiresPerson(review.boundedEvidence(r.conflicts)));
    body = toReview ? `${name}: Running → Review. ${what}` : `${name}: Running → Ready. ${what}`;
    e = {
      kind: "result",
      base_sha: sums[0],
      head_sha: sums[1],
      ref_name: r.ref,
      facts,
      green: isGreen,
    };
    if (r.author !== undefined && r.author !== null) e.author = r.author;
  } else if (req.review !== undefined && req.review !== null) {
    const r = req.review;
    const build = run.candidate_id === null ? null : workRun(ip.db, run.candidate_id);
    if (build === null) throw new StoreError({ kind: "run_gone" });
    const [summary, outcome] = reviewSummary(t, build, r.verdict);
    what = `Run ${run8}: ${summary}`;
    body = `${name}: ${what}`;
    e = {
      kind: "review",
      candidate: r.candidate,
      base_sha: sha(r.base_sha, "base_sha"),
      head_sha: sha(r.head_sha, "head_sha"),
      verdict: JSON.stringify(r.verdict),
      outcome,
    };
    if (r.ocr !== undefined) e.ocr = JSON.stringify(r.ocr);
  } else if (req.ask !== undefined && req.ask !== null) {
    const a = req.ask;
    what = `Run ${run8}: asked ${a.project}: ${cut(a.title, 200)}`;
    body = `${name}: Running → Backlog. ${what}`;
    e = { kind: "ask", project: a.project, title: a.title, text: a.text, previous: a.previous };
  } else if (req.unchanged !== undefined && req.unchanged !== null) {
    const head = sha(req.unchanged.head_sha, "head_sha");
    what = `Run ${run8}: code unchanged at ${short(head)}, same candidate resubmitted.`;
    body = `${name}: Running → Review. ${what}`;
    e = { kind: "unchanged", head_sha: head };
  } else if (req.already_done !== undefined && req.already_done !== null) {
    const a = req.already_done;
    const head = sha(a.head_sha, "head_sha");
    const where = cut(a.evidence.trim().replaceAll("\n", " "), 300);
    what = `Run ${run8}: already done on main at ${short(head)}, nothing changed. Evidence: ${where}`;
    body = `${name}: Running → Review. ${what}`;
    e = { kind: "already_done", head_sha: head, evidence: a.evidence };
  } else if (req.infrastructure != null) {
    what = `Run ${run8} interrupted: ${cut(req.infrastructure, 300)}`;
    body = `${name}: ${what} The Ticket will retry when a worker can take it.`;
    e = { kind: "infrastructure", why: req.infrastructure };
  } else {
    const why = req.failed ?? "";
    what = `Run ${run8} failed: ${cut(why.trim(), 160)}`;
    body =
      run.purpose === "review" ? `${name}: Review. ${what}` : `${name}: Running → Ready. ${what}`;
    // A review that sends the Ticket to the lead at once names its whole reason.
    const toLead = leadReason(why);
    if (run.purpose === "review" && toLead !== undefined)
      body = cut(`${name}: Review. Run ${run8} failed: ${toLead}`, limits.bodyChars);
    e = { kind: "failed", why };
  }
  // The agent's own words go into the thread as words, marked so.
  let says =
    req.route === undefined || req.route === null ? "" : ` Model: ${routeSummary(req.route)}.`;
  if (report !== null) says += ` Its agent says: ${cut(report.replaceAll("\n", " "), 400)}`;
  let post = null;
  try {
    post = line(ip, chat, t.thread_id, "", limits, now);
    post.msg.body = `${body}${says}`;
  } catch (err) {
    if (!(err instanceof ApiError && denied.has(err.code))) throw err;
    post = null;
  }
  // A failure that sends the Ticket to the lead at once says so, with its own reason.
  const lead = e.kind === "failed" ? leadReason(e.why) : undefined;
  const stuckBody =
    lead === undefined
      ? stuck(name, what)
      : cut(
          `${name}: Running → Ready. Run ${run8} failed: ${lead} It waits for the lead.`,
          limits.bodyChars,
        );
  const done = workEndRun(ip.db, id, req.fence, said, e, by, {
    post,
    stuck_body: stuckBody,
    body_chars: limits.bodyChars,
  });
  if ("done" in done) {
    maintain(ip.project.id, "admit Queue", () => admit(ip.project, ip.db, limits, now));
    notify(st.hub, ip.project.id);
  }
  const after = workRun(ip.db, id);
  if (after === null) throw missing();
  return c.json(ended(ip, after));
}

const ActivityReq = z.strictObject({
  fence: z.number().int(),
  source: activity.Source.nullish(),
  route: RouteShape.nullish(),
  entries: z.array(activity.EntryShape).default(() => []),
  /**
   * What the agent's session uses (ACP `usage_update`), the last one kept.
   * Optional: a report of an older machine is taken as it is.
   */
  usage: usage.UsageShape.nullish(),
});
type ActivityReq = z.infer<typeof ActivityReq>;

/** The checked report, with its route as the text that is kept. */
function checked(req: ActivityReq): string | null {
  if (req.entries.length > activity.MAX_BATCH)
    throw invalid("Report at most 100 activity entries at once.");
  for (const x of req.entries) {
    const bad = activity.entryError(x);
    if (bad !== undefined) throw invalid(bad);
  }
  if (req.usage !== undefined && req.usage !== null) {
    const bad = usage.usageError(req.usage);
    if (bad !== undefined) throw invalid(bad);
  }
  if (req.route === undefined || req.route === null) return null;
  const bad = routeError(req.route);
  if (bad !== undefined) throw invalid(bad);
  return JSON.stringify(req.route);
}

async function report(c: Context, st: AppState, plan: boolean): Promise<Response> {
  const req = await jsonBody(c, ActivityReq, activity.REPORT_BYTES);
  const route = checked(req);
  const ip = inProjectAs(c, st);
  const [session, by] = runner(ip, stNow(st));
  const id = (c.req.param("id") ?? "").toUpperCase();
  const keep = plan ? workShapeReportActivity : workRunReportActivity;
  const used = req.usage ?? null;
  keep(ip.db, id, req.fence, session, by, req.source ?? null, route, req.entries, used);
  notify(st.hub, ip.project.id);
  return c.body(null, 204);
}

/** `POST /v1/projects/{p}/runs/{id}/activity`. */
export const runActivity = (c: Context, st: AppState) => report(c, st, false);

/** `POST /v1/projects/{p}/shape-runs/{id}/activity`. */
export const shapeActivity = (c: Context, st: AppState) => report(c, st, true);
