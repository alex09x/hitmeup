/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The deploy routes (no Rust counterpart). The machine acts for its account,
// which must own or administer the project, as for the release routes:
// - `GET /v1/worker/deploy-jobs`: the deploys waiting for the machine, from the
//   projects it serves that carry a `deploy_rule`, each with the rule and the
//   quiet window (a due deploy is written the first time it is asked for);
// - `POST /v1/worker/projects/{p}/deploys/{id}/claim`: the machine takes one.
//   Red or unknown CI refuses it: `{applied: false, refused: true, reason}` and
//   the journal keeps the row as `refused`;
// - `POST /v1/worker/projects/{p}/deploys/{id}/report` `{outcome, steps, reason?}`:
//   the machine that holds the claim reports how it ended. A failure opens one
//   urgent Request "Fix the deploy" on the board (none while one is open);
// - `GET /v1/projects/{p}/deploys`: the project's journal, newest first, for any
//   member of the project.

import { ApiError, type deploy, ulid } from "@hitmeup/proto";
import {
  DEPLOY_STEPS,
  type DeployReport,
  FIX_TITLE,
  REPORT_OUTCOMES,
  STEP_OUTCOMES,
} from "@hitmeup/store/src/project/deploy-report.ts";
import {
  claimDeploy,
  type Deploy,
  type DeployFix,
  deploysDue,
  getDeploy,
  listDeploys,
  reportDeploy,
} from "@hitmeup/store/src/project/deploys.ts";
import { projectSettings } from "@hitmeup/store/src/project/settings.ts";
import { workerTeamGroup } from "@hitmeup/store/src/project/work-issues.ts";
import { listMemberships } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import { groupChat } from "../messaging/chat.ts";
import { type InProject, isAdmin, resolveMember } from "../projects.ts";
import { inProjectAs } from "../routes/reading.ts";
import { codeFor } from "../routes/work-requests.ts";
import { type AppState, now as stNow } from "../state.ts";
import * as work from "../work/core.ts";
import { workerCaller, workerLive } from "./auth.ts";
import { adminOf } from "./groupers.ts";

/** The most bytes a report may be (16 steps of bounded output, with room). */
const REPORT_BYTES = 262_144;

const Report = z.strictObject({
  outcome: z.enum(REPORT_OUTCOMES),
  steps: z
    .array(
      z.strictObject({
        step: z.enum(DEPLOY_STEPS),
        outcome: z.enum(STEP_OUTCOMES),
        log: z.string().max(100_000),
      }),
    )
    .max(16),
  reason: z.string().max(10_000).nullable().optional(),
});

/** The rule and its quiet window, as the machine reads them. */
function ruleView(rule: deploy.DeployRule) {
  return {
    rule,
    quiet: {
      threshold: rule.quiet_threshold,
      limit_s: rule.quiet_limit_s,
      hold_last_s: rule.quiet_hold_last_s,
    },
  };
}

/** `GET /v1/worker/deploy-jobs`. */
export function jobs(c: Context, st: AppState): Response {
  const who = workerCaller(c.req.raw.headers, st);
  if (!workerLive(st, who)) throw ApiError.authInvalid();
  const items: Record<string, unknown>[] = [];
  for (const m of listMemberships(st.db, who.account_id)) {
    const ip = resolveMember(st.db, st.projects, who.account_id, m.project_id);
    if (ip === null || ip.project.state !== "active" || !isAdmin(ip.me) || ip.me.paused_at !== null)
      continue;
    const rule = projectSettings(ip.db).deploy_rule;
    if (rule === null) continue;
    for (const d of deploysDue(ip.db)) {
      items.push({
        project: ip.project.name,
        project_id: ip.project.id,
        ...d,
        ...ruleView(rule),
      });
    }
  }
  return c.json({ items });
}

/** `POST /v1/worker/projects/{p}/deploys/{id}/claim`. */
export function claim(c: Context, st: AppState): Response {
  const who = workerCaller(c.req.raw.headers, st);
  const ip = adminOf(c, st);
  const id = c.req.param("id") ?? "";
  if (getDeploy(ip.db, id) === null) throw ApiError.addressNotFound(`deploy ${id}`);
  const done = claimDeploy(ip.db, id, who.worker_id);
  const rule = projectSettings(ip.db).deploy_rule;
  const refused = !done.applied && done.deploy.state === "refused";
  if (refused) notify(st.hub, ip.project.id);
  return c.json({
    applied: done.applied,
    refused,
    reason: refused ? done.deploy.reason : null,
    deploy: done.deploy,
    ...(done.applied && rule !== null ? ruleView(rule) : {}),
  });
}

/** What opens the "Fix the deploy" Request, in the group of the repository's worker team, else `#all`. */
function fixPlan(st: AppState, ip: InProject, d: Deploy, now: number): DeployFix {
  const team = workerTeamGroup(ip.db, d.repo);
  const chat = groupChat(ip, team === null ? "#all" : `#${team.name}`);
  const code = codeFor(ip, null, FIX_TITLE);
  const said = `Request ${code}: ${FIX_TITLE}. The deploy of ${d.commit_sha} did not succeed.`;
  return {
    by: work.by(ip, now),
    request: { id: ulid(), code, chat_id: chat.id },
    post: work.line(ip, chat, null, said, st.msgLimits, now),
  };
}

/** `POST /v1/worker/projects/{p}/deploys/{id}/report`. */
export async function report(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Report, REPORT_BYTES);
  const who = workerCaller(c.req.raw.headers, st);
  const ip = adminOf(c, st);
  const id = c.req.param("id") ?? "";
  const d = getDeploy(ip.db, id);
  if (d === null) throw ApiError.addressNotFound(`deploy ${id}`);
  const rep: DeployReport = {
    outcome: req.outcome,
    steps: req.steps,
    ...(req.reason === undefined ? {} : { reason: req.reason }),
  };
  const fix = req.outcome === "deployed" ? null : fixPlan(st, ip, d, stNow(st));
  const done = reportDeploy(ip.db, id, who.worker_id, rep, fix);
  if (done.applied) notify(st.hub, ip.project.id);
  return c.json({
    applied: done.applied,
    deploy: done.deploy,
    request:
      done.request === null
        ? null
        : { id: done.request.id, code: done.request.code, state: done.request.state },
  });
}

/** `GET /v1/projects/{p}/deploys?limit=`: the journal, for any member. */
export function journal(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  const asked = Number(c.req.query("limit"));
  const items = listDeploys(ip.db, Number.isFinite(asked) && asked > 0 ? asked : undefined);
  return c.json({ items });
}
