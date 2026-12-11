/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The stand's main check on the server side (no Rust counterpart):
// `GET /v1/worker/main-check-repos` lists the repositories whose project has
// the setting `main_check`, for the machine's lane; `GET
// /v1/projects/{p}/repos/{name}/ci/log` serves the stored log of the
// repository's CI state, which a stand report's run_url points to.

import { ApiError, type mainCheck, parseGitHubRepo } from "@hitmeup/proto";
import { ciBase } from "@hitmeup/store/src/project/ci-base.ts";
import { projectSettings } from "@hitmeup/store/src/project/settings.ts";
import { workRepoLink } from "@hitmeup/store/src/project/work-repo-link.ts";
import { workRepos } from "@hitmeup/store/src/project/work-setup.ts";
import { listMemberships } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { isAdmin, resolveMember } from "../projects.ts";
import { inProjectAs } from "../routes/reading.ts";
import { name } from "../routes/work-setup.ts";
import type { AppState } from "../state.ts";
import { workerCaller, workerLive } from "./auth.ts";

type MainCheck = mainCheck.MainCheck;

/** Whether `rule` covers repository `repo` (it names one repository, or all of the project's). */
export const covers = (rule: MainCheck, repo: string): boolean =>
  rule.repo === undefined || rule.repo.toLowerCase() === repo.toLowerCase();

/** `GET /v1/worker/main-check-repos`. */
export function mainCheckRepos(c: Context, st: AppState): Response {
  const who = workerCaller(c.req.raw.headers, st);
  if (!workerLive(st, who)) throw ApiError.authInvalid();
  const items: {
    project: string;
    project_id: string;
    repo: string;
    branch: string;
    has_github: boolean;
    check: MainCheck;
  }[] = [];
  for (const m of listMemberships(st.db, who.account_id)) {
    const ip = resolveMember(st.db, st.projects, who.account_id, m.project_id);
    if (ip === null || ip.project.state !== "active" || !isAdmin(ip.me) || ip.me.paused_at !== null)
      continue;
    const rule = projectSettings(ip.db).main_check;
    if (rule === null) continue;
    for (const r of workRepos(ip.db)) {
      if (!covers(rule, r.name)) continue;
      const github = workRepoLink(ip.db, r.name)?.github;
      const has_github =
        github !== null && github !== undefined && parseGitHubRepo(github) !== undefined;
      if (has_github && !rule.also_with_github) continue;
      items.push({
        project: ip.project.name,
        project_id: ip.project.id,
        repo: r.name,
        branch: r.base,
        has_github,
        check: rule,
      });
    }
  }
  return c.json({ items });
}

/** `GET /v1/projects/{p}/repos/{name}/ci/log`: the stored log of the repository's CI state, for any member. */
export function ciLog(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  const n = name(c.req.param("name") ?? "", "name");
  const log = ciBase(ip.db, n)?.log ?? null;
  if (log === null) throw ApiError.addressNotFound(`CI log of repository ${n}`);
  return c.text(log);
}
