/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The release Run's routes for the machine (no Rust counterpart). The machine
// acts for its account, which must own or administer the project:
// - `GET /v1/worker/group-release-jobs`: every merged group of those projects
//   whose project has `release_after_group_merge` on and that no Run holds,
//   with the Requests and issues of the group, the steps already recorded, the
//   run time limit of the release role and the rules (the project's text with
//   the entry keys of `release_rules_keys`);
// - `POST /v1/worker/projects/{p}/groups/{code}/release/start`: the machine
//   claims the group for its Run (`applied: false` when a Run holds it);
// - `POST /v1/worker/projects/{p}/groups/{code}/release` `{ok, steps, why?}`:
//   the Run's report. Success ends the group as released; failure leaves it
//   waiting for a person with the reason; the steps are kept either way. An
//   `interrupted` report (a worker drain cut the Run off) keeps the group
//   releasing and free for the next Run. The claim may name its `attempt`
//   (`{attempt}`): it applies only while that attempt is the next one.

import { ApiError, groups } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import {
  claimRelease,
  releaseJobs,
  releaseReport,
} from "@hitmeup/store/src/project/request-groups-release.ts";
import { releaseTagReport } from "@hitmeup/store/src/project/request-groups-release-tag.ts";
import { projectSettings } from "@hitmeup/store/src/project/settings.ts";
import { listMemberships } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { jsonBody, optionalJsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import { isAdmin, resolveMember } from "../projects.ts";
import type { AppState } from "../state.ts";
import { type RulesHandoff, rulesBlock } from "../work/rules.ts";
import { runLimit } from "../work/run-limit.ts";
import { workerCaller, workerLive } from "./auth.ts";
import { adminOf } from "./groupers.ts";

/**
 * The rules block of a release job: the project's rules text, and as the knowledge-base
 * keys the entries the setting `release_rules_keys` names (the machine fetches
 * every one; a job whose entry cannot be fetched starts no Run).
 */
function releaseRules(db: ProjectDb): { rules?: RulesHandoff } {
  const keys = [...projectSettings(db).release_rules_keys];
  const base = rulesBlock(db).rules;
  if (base === undefined && keys.length === 0) return {};
  return { rules: { revision: base?.revision ?? 0, text: base?.text ?? "", keys } };
}

/** `GET /v1/worker/group-release-jobs`. */
export function jobs(c: Context, st: AppState): Response {
  const who = workerCaller(c.req.raw.headers, st);
  if (!workerLive(st, who)) throw ApiError.authInvalid();
  const items: Record<string, unknown>[] = [];
  for (const m of listMemberships(st.db, who.account_id)) {
    const ip = resolveMember(st.db, st.projects, who.account_id, m.project_id);
    if (ip === null || ip.project.state !== "active" || !isAdmin(ip.me) || ip.me.paused_at !== null)
      continue;
    for (const g of releaseJobs(ip.db)) {
      items.push({
        project: ip.project.name,
        project_id: ip.project.id,
        ...g,
        ...runLimit(ip, "release"),
        ...releaseRules(ip.db),
      });
    }
  }
  return c.json({ items });
}

/** `POST /v1/worker/projects/{p}/groups/{code}/release/start`. */
export async function start(c: Context, st: AppState): Promise<Response> {
  // Authorize first; then the optional body is read once, bounded as it arrives:
  // none (or `{}`) is the unfenced claim, `{attempt}` is fenced.
  const ip = adminOf(c, st);
  const req: groups.ReleaseClaim = await optionalJsonBody(c, groups.ReleaseClaim, {});
  const done = claimRelease(ip.db, c.req.param("code") ?? "", req.attempt);
  if (done.applied) notify(st.hub, ip.project.id);
  return c.json(done);
}

/**
 * `POST /v1/worker/projects/{p}/release-tag` `{repo, tag, ok, run_url, release_url?, why?}`:
 * the CI watcher's verdict on the release workflow run of a tag in a repository.
 * A tag no group of that repository has, or a verdict already recorded, changes nothing.
 */
export async function tagReport(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, groups.ReleaseTagReport);
  const ip = adminOf(c, st);
  const done = releaseTagReport(ip.db, req.repo, req);
  if (done.applied) notify(st.hub, ip.project.id);
  return c.json(done);
}

/** `POST /v1/worker/projects/{p}/groups/{code}/release`. */
export async function report(c: Context, st: AppState): Promise<Response> {
  const ip = adminOf(c, st);
  const req = await jsonBody(c, groups.ReleaseReport);
  const done = releaseReport(ip.db, c.req.param("code") ?? "", req);
  if (done.applied) notify(st.hub, ip.project.id);
  return c.json(done);
}
