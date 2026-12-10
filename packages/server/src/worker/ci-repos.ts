/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `GET /v1/worker/ci-repos` (no Rust counterpart): the repositories the CI
// watcher of this machine reads: every linked repository whose link is a GitHub
// repository, in the projects the machine's account administers, with the base
// branch and the project's effective `ci_watch_interval_s`.

import { ApiError, parseGitHubRepo } from "@hitmeup/proto";
import { projectSettings } from "@hitmeup/store/src/project/settings.ts";
import { workRepoLink } from "@hitmeup/store/src/project/work-repo-link.ts";
import { workRepos } from "@hitmeup/store/src/project/work-setup.ts";
import { listMemberships } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { isAdmin, resolveMember } from "../projects.ts";
import type { AppState } from "../state.ts";
import { workerCaller, workerLive } from "./auth.ts";

/** `GET /v1/worker/ci-repos`. */
export function ciRepos(c: Context, st: AppState): Response {
  const who = workerCaller(c.req.raw.headers, st);
  if (!workerLive(st, who)) throw ApiError.authInvalid();
  const items: {
    project: string;
    project_id: string;
    repo: string;
    github: string;
    branch: string;
    ci_watch_interval_s: number;
  }[] = [];
  for (const m of listMemberships(st.db, who.account_id)) {
    const ip = resolveMember(st.db, st.projects, who.account_id, m.project_id);
    if (ip === null || ip.project.state !== "active" || !isAdmin(ip.me) || ip.me.paused_at !== null)
      continue;
    for (const r of workRepos(ip.db)) {
      const github = workRepoLink(ip.db, r.name)?.github;
      if (github === null || github === undefined || parseGitHubRepo(github) === undefined)
        continue;
      items.push({
        project: ip.project.name,
        project_id: ip.project.id,
        repo: r.name,
        github,
        branch: r.base,
        ci_watch_interval_s: projectSettings(ip.db).ci_watch_interval_s,
      });
    }
  }
  return c.json({ items });
}
