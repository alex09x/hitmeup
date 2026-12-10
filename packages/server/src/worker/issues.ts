/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `POST /v1/worker/projects/{p}/repos/{name}/issues`: the machine that has the
// gh login hands in one issue of a repository whose intake is on. The machine
// acts for its account, which must own or administer the project (as for its
// grants); one issue is one Request, however often it is handed in.

import { ApiError, ulid } from "@hitmeup/proto";
import { projectSettings } from "@hitmeup/store/src/project/settings.ts";
import { workRepoLink } from "@hitmeup/store/src/project/work-repo-link.ts";
import { workRepos } from "@hitmeup/store/src/project/work-setup.ts";
import { listMemberships } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { isAdmin, resolveMember } from "../projects.ts";
import { Issue, submit } from "../routes/work-issues.ts";
import { name } from "../routes/work-setup.ts";
import type { AppState } from "../state.ts";
import { workerCaller, workerLive } from "./auth.ts";

/**
 * `GET /v1/worker/issue-repos`: every linked repository with issue intake on in
 * the projects the machine's account administers, whether or not a team of this
 * machine is set up for it.
 */
export function repos(c: Context, st: AppState): Response {
  const who = workerCaller(c.req.raw.headers, st);
  if (!workerLive(st, who)) throw ApiError.authInvalid();
  const items: {
    project: string;
    project_id: string;
    repo: string;
    github: string;
    poll_interval_s: number;
  }[] = [];
  for (const m of listMemberships(st.db, who.account_id)) {
    const ip = resolveMember(st.db, st.projects, who.account_id, m.project_id);
    if (ip === null || ip.project.state !== "active" || !isAdmin(ip.me) || ip.me.paused_at !== null)
      continue;
    for (const r of workRepos(ip.db)) {
      const l = workRepoLink(ip.db, r.name);
      if (l?.issues_intake === true && l.github !== null && l.github !== undefined) {
        items.push({
          project: ip.project.name,
          project_id: ip.project.id,
          repo: r.name,
          github: l.github,
          poll_interval_s: projectSettings(ip.db).github_poll_interval_s,
        });
      }
    }
  }
  return c.json({ items });
}

/**
 * The most bytes one batch body takes: a poll hands in every open issue of the
 * repository, each up to the single-issue limit, so the body is far larger than
 * one message envelope. The number of issues is not capped: a poll is never split.
 */
export const BATCH_BYTES = 64 * 1024 * 1024;

const Batch = z.strictObject({ issues: z.array(Issue).min(1) });

/**
 * `POST /v1/worker/projects/{p}/repos/{name}/issues/batch`: everything one poll
 * found, handed in together. The Requests that are new make one batch (none when
 * every issue is already a Request: handing the same issues in again changes
 * nothing). With grouping on they stay unsorted and start no work; with it off
 * they are ordinary Requests. An issue the server refuses is named in `failed`
 * and does not hold back the others.
 */
export async function batch(c: Context, st: AppState): Promise<Response> {
  const who = workerCaller(c.req.raw.headers, st);
  const req = await jsonBody(c, Batch, BATCH_BYTES);
  const n = name(c.req.param("name") ?? "", "name");
  if (!workerLive(st, who)) throw ApiError.authInvalid();
  const missing = () => ApiError.addressNotFound(`project ${c.req.param("p") ?? ""}`);
  const ip = resolveMember(st.db, st.projects, who.account_id, c.req.param("p") ?? "");
  if (ip === null || ip.project.state !== "active" || !isAdmin(ip.me) || ip.me.paused_at !== null)
    throw missing();
  if (!(workRepoLink(ip.db, n)?.issues_intake ?? false))
    throw ApiError.addressNotFound(`issue intake of repository ${n}`);
  const id = ulid();
  const items: { number: number; id: string; code: string; created: boolean }[] = [];
  const failed: { number: number; error: string }[] = [];
  for (const i of req.issues) {
    try {
      const [view, created] = submit(st, ip, n, i, id);
      items.push({ number: i.number, id: String(view.id), code: String(view.code), created });
    } catch (e) {
      failed.push({ number: i.number, error: e instanceof Error ? e.message : String(e) });
    }
  }
  const made = items.filter((x) => x.created).length;
  return c.json(
    { batch: made > 0 ? id : null, created: made, items, failed },
    made > 0 ? 201 : 200,
  );
}

/** `POST /v1/worker/projects/{p}/repos/{name}/issues`. */
export async function intake(c: Context, st: AppState): Promise<Response> {
  const who = workerCaller(c.req.raw.headers, st);
  const req = await jsonBody(c, Issue);
  const n = name(c.req.param("name") ?? "", "name");
  if (!workerLive(st, who)) throw ApiError.authInvalid();
  const missing = () => ApiError.addressNotFound(`project ${c.req.param("p") ?? ""}`);
  const ip = resolveMember(st.db, st.projects, who.account_id, c.req.param("p") ?? "");
  if (ip === null || ip.project.state !== "active" || !isAdmin(ip.me) || ip.me.paused_at !== null)
    throw missing();
  // Intake switched off since the machine looked: nothing is taken.
  if (!(workRepoLink(ip.db, n)?.issues_intake ?? false))
    throw ApiError.addressNotFound(`issue intake of repository ${n}`);
  const [view, created] = submit(st, ip, n, req);
  return c.json(view, created ? 201 : 200);
}
