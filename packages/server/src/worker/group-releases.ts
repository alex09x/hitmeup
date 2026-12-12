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
// - `GET /v1/worker/group-release-jobs`: in those projects, every legacy group
//   release (`kind: "group"`) that no Run holds, and the release train's job
//   (`kind: "train"`, at most one per project; the listing starts a train that
//   is due), each with the Requests and issues, the steps already recorded, the
//   run time limit of the release role and the rules (the project's text with
//   the entry keys of `release_rules_keys`);
// - `POST /v1/worker/projects/{p}/trains/{code}/release/start` and
//   `.../trains/{code}/release`: the claim and the report of a train's Run, as
//   for a group; a train's success carries `version`, `tag` and `changelog`
//   and is refused (422) when they do not fit;
// - `POST /v1/worker/projects/{p}/groups/{code}/release/start`: the machine
//   claims the group for its Run (`applied: false` when a Run holds it);
// - `POST /v1/worker/projects/{p}/groups/{code}/release` `{ok, steps, why?}`:
//   the Run's report. Success ends the group as released; failure leaves it
//   waiting for a person with the reason; the steps are kept either way. An
//   `interrupted` report (a worker drain cut the Run off) keeps the group
//   releasing and free for the next Run. The claim may name its `attempt`
//   (`{attempt}`): it applies only while that attempt is the next one.

import { ApiError, groups } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import {
  claimRelease,
  releaseJobs,
  releaseReport,
} from "@hitmeup/store/src/project/request-groups-release.ts";
import { releaseTagReport } from "@hitmeup/store/src/project/request-groups-release-tag.ts";
import { claimTrain, trainJobs } from "@hitmeup/store/src/project/request-groups-train-jobs.ts";
import { trainReport } from "@hitmeup/store/src/project/request-groups-train-report.ts";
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
    // The legacy releases of one group each, then the train's job (at most one).
    for (const g of [...releaseJobs(ip.db), ...trainJobs(ip.db)]) {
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

/** `f`, with an unknown train refused as `address.not_found`. */
function ofTrain<T>(code: string, f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (isKind(e, "not_found")) throw ApiError.addressNotFound(`release train ${code}`);
    throw e;
  }
}

/** `POST /v1/worker/projects/{p}/trains/{code}/release/start`: the claim of a train. */
export async function trainStart(c: Context, st: AppState): Promise<Response> {
  const ip = adminOf(c, st);
  const req: groups.ReleaseClaim = await optionalJsonBody(c, groups.ReleaseClaim, {});
  const code = c.req.param("code") ?? "";
  const done = ofTrain(code, () => claimTrain(ip.db, code, req.attempt));
  if (done.applied) notify(st.hub, ip.project.id);
  return c.json(done);
}

/** `POST /v1/worker/projects/{p}/trains/{code}/release`: the report of a train's Run. */
export async function trainReportRoute(c: Context, st: AppState): Promise<Response> {
  const ip = adminOf(c, st);
  const req = await jsonBody(c, groups.ReleaseReport);
  const code = c.req.param("code") ?? "";
  const done = ofTrain(code, () => trainReport(ip.db, code, req));
  if (done.applied) notify(st.hub, ip.project.id);
  return c.json(done);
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
