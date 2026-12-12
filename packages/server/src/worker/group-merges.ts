/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The group merge Run's routes for the worker lane (no Rust counterpart). The
// machine acts for its account, which must own or administer the project (as
// for the group review):
// - `GET /v1/worker/group-merge-jobs`: the wanted merges of those projects,
//   each with the group branch, the base, the conflicting paths, the attempt,
//   the check profile, the rules and the builder's run time limit;
// - `POST /v1/worker/projects/{p}/groups/{code}/merge/claim`: the lane claims
//   one; the reply is the GroupMergeClaim itself, or `{ claim: null, state }`
//   when it is not wanted (e.g. another Run holds it); the lease is the
//   builder's run time limit, and a Run that says nothing past it and a grace
//   counts as one failed attempt;
// - `POST /v1/worker/projects/{p}/groups/{code}/merge/result` (GroupMergeResult): the
//   Run's report, naming its claim; a report of an older claim changes nothing;
// - `POST /v1/worker/projects/{p}/groups/{code}/merge/refused` (GroupMergeRefused):
//   why the lane does not take the merge of the named attempt, repeated on every
//   check while it stands. The group waits for a person with it until a claim, or
//   until no report comes within the expiry (request-groups-merge-refused.ts); a
//   reason that stands for the lead delay is told to the lead once. A report of
//   another attempt changes nothing.

import {
  ApiError,
  type GroupMergeClaim,
  GroupMergeJob,
  GroupMergeRefused,
  GroupMergeResult,
} from "@hitmeup/proto";
import { projectPause } from "@hitmeup/store/src/project/pause.ts";
import {
  claimMerge,
  mergeReport,
  type WantedMerge,
  wantedMerges,
} from "@hitmeup/store/src/project/request-groups-merge.ts";
import { mergeRefused } from "@hitmeup/store/src/project/request-groups-merge-refused.ts";
import { workProfile, workRepos } from "@hitmeup/store/src/project/work-setup.ts";
import { listMemberships } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { jsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import { type InProject, isAdmin, resolveMember } from "../projects.ts";
import { tellLead } from "../routes/work-queue-merges.ts";
import type { AppState } from "../state.ts";
import { rulesBlock } from "../work/rules.ts";
import { runLimit } from "../work/run-limit.ts";
import { workerCaller, workerLive } from "./auth.ts";
import { adminOf } from "./groupers.ts";

/** The checks of profile `name` the Run runs on its result (none reserved for the full test). */
function profileOf(ip: InProject, name: string | null): GroupMergeJob["profile"] {
  const p = name === null ? null : workProfile(ip.db, name, null);
  if (p === null) return { name: name ?? "none", checks: [], timeout_s: 600 };
  const all = JSON.parse(p.checks) as string[][];
  const checks = all.filter((_, i) => !p.full_only.includes(i));
  return { name: p.name, checks, timeout_s: p.timeout_s };
}

/** The job of wanted merge `m`, or null when it cannot be told (no repository binding). */
function jobOf(ip: InProject, m: WantedMerge): GroupMergeJob | null {
  const r = workRepos(ip.db).find((x) => x.name.toLowerCase() === m.repo.toLowerCase());
  if (r === undefined) return null;
  const rules = rulesBlock(ip.db).rules;
  const v = GroupMergeJob.safeParse({
    project: ip.project.name,
    group: m.code,
    branch: m.branch,
    repo: r.name,
    repo_url: r.url,
    base: m.base,
    ...(m.consolidation === true ? { consolidation: true, repo_base: r.base } : {}),
    paths: m.paths,
    attempt: m.attempt,
    profile: profileOf(ip, m.profile),
    rules: { text: rules?.text ?? "", keys: rules?.keys ?? [] },
    ...runLimit(ip, "builder"),
  });
  return v.success ? v.data : null;
}

/** `GET /v1/worker/group-merge-jobs`. */
export function jobs(c: Context, st: AppState): Response {
  const who = workerCaller(c.req.raw.headers, st);
  if (!workerLive(st, who)) throw ApiError.authInvalid();
  const items: GroupMergeJob[] = [];
  for (const m of listMemberships(st.db, who.account_id)) {
    const ip = resolveMember(st.db, st.projects, who.account_id, m.project_id);
    if (ip === null || ip.project.state !== "active" || !isAdmin(ip.me) || ip.me.paused_at !== null)
      continue;
    if (projectPause(ip.db) !== null) continue;
    const wanted = wantedMerges(ip.db);
    if (wanted.failed.length > 0 || wanted.withdrawn.length > 0) notify(st.hub, ip.project.id);
    // A merge reason that stood for the lead delay is told here too (once).
    tellLead(ip, st);
    for (const w of wanted.jobs) {
      const job = jobOf(ip, w);
      if (job !== null) items.push(job);
    }
  }
  return c.json({ items });
}

/** `POST /v1/worker/projects/{p}/groups/{code}/merge/claim`. */
export function claim(c: Context, st: AppState): Response {
  const ip = adminOf(c, st);
  const code = c.req.param("code") ?? "";
  const leaseMs = runLimit(ip, "builder").run_limit_s * 1000;
  const done = claimMerge(ip.db, code, leaseMs);
  if (done === null) throw ApiError.addressNotFound(`group ${code}`);
  tellLead(ip, st);
  const job = done.claim === undefined ? null : jobOf(ip, done.claim.job);
  if (done.applied || done.failed.length > 0) notify(st.hub, ip.project.id);
  if (done.claim === undefined || job === null) return c.json({ claim: null, state: done.state });
  // The lane decodes the whole reply as the strict, flat GroupMergeClaim.
  const { claim: id, fence, lease_until } = done.claim;
  const held: GroupMergeClaim = { claim: id, fence, lease_until, job };
  return c.json(held);
}

/** `POST /v1/worker/projects/{p}/groups/{code}/merge/result`. */
export async function report(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, GroupMergeResult, 1024 * 1024);
  const ip = adminOf(c, st);
  const code = c.req.param("code") ?? "";
  const done = mergeReport(ip.db, code, req);
  if (done === null) throw ApiError.addressNotFound(`group ${code}`);
  if (done.applied || done.failed.length > 0) notify(st.hub, ip.project.id);
  tellLead(ip, st);
  return c.json({ applied: done.applied, state: done.state });
}

/** `POST /v1/worker/projects/{p}/groups/{code}/merge/refused`. */
export async function refused(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, GroupMergeRefused);
  const ip = adminOf(c, st);
  const code = c.req.param("code") ?? "";
  const done = mergeRefused(ip.db, code, req);
  if (done === null) throw ApiError.addressNotFound(`group ${code}`);
  if (done.changed) notify(st.hub, ip.project.id);
  // A report of another attempt has no effect at all; expiry and notices are the jobs route's.
  if (done.applied) tellLead(ip, st);
  return c.json({ applied: done.applied, state: done.state });
}
