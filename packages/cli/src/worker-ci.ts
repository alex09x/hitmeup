/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The CI watcher lane (no Rust counterpart). It is not an agent role and starts
// no Run: beside the Queue and the other lanes, at the `ci_watch_interval_s` of
// each project, the machine that has the gh login reads the workflow runs of
// the base branch of every repository with a GitHub link, decides green or red
// for the head commit, and reports to the server (`ci/base`), which keeps the
// state and opens or closes the urgent Request "fix main". A red report carries
// the first red and the last green commit, the failed run and the end of the
// failed jobs' logs. A GitHub error is said and the repository is read again at
// the next tick (the attempt does not count toward the interval); a repository
// that fails does not stop the others.

import { type Client, files, segment } from "@hitmeup/client";
import { CI_EXCERPT_MAX, parseGitHubRepo } from "@hitmeup/proto";
import { z } from "zod";
import { github } from "./github.ts";
import { actionsGithub, type GithubActions } from "./github-actions.ts";
import { watchTags } from "./worker-ci-tags.ts";
import { verdictOf } from "./worker-ci-verdict.ts";
import { persist, stateDir } from "./worker-state.ts";

/** How often the worker looks at whether a repository is due (ms): the least interval is 60 s. */
export const CI_CHECK_MS = 60_000;

const FILE = "ci-watch.json";

const State = z.record(z.string(), z.object({ github: z.string(), at: z.number() }));
type State = z.infer<typeof State>;

function load(config: string): State {
  try {
    const r = State.safeParse(files.loadJson(stateDir(config), FILE));
    return r.success ? r.data : {};
  } catch {
    return {};
  }
}

/** A repository the watcher reads, as the server lists it. */
export interface CiRepo {
  project: string;
  project_id: string;
  repo: string;
  github: string;
  /** The base branch. */
  branch: string;
  /** The project's effective interval (s). */
  ci_watch_interval_s: number;
  /** The tags of the releases made in this repository whose workflow verdict is awaited. */
  release_tags?: string[];
}

const Listed = z.object({
  items: z.array(
    z.object({
      project: z.string(),
      project_id: z.string(),
      repo: z.string(),
      github: z.string(),
      branch: z.string(),
      ci_watch_interval_s: z.number().positive(),
      release_tags: z.array(z.string()).default([]),
    }),
  ),
});

/** The repositories with a GitHub link in the projects this machine's account administers. */
export async function ciRepos(c: Client): Promise<CiRepo[]> {
  const r = Listed.safeParse(await c.call("GET", "/v1/worker/ci-repos"));
  if (!r.success) throw new Error("Invalid CI repositories reply.");
  return r.data.items;
}

/** Whether a repository is due: never read, or its interval has passed since the last read. */
export const ciDue = (g: CiRepo, lastAt: number | undefined, now: number): boolean =>
  lastAt === undefined || now - lastAt >= g.ci_watch_interval_s * 1000;

/** The ends of the failed jobs' logs of a run as one text, within the report's limit. */
async function excerptOf(a: GithubActions, run: { id: number; name: string; url: string }) {
  // A GitHub error here is not hidden: the report fails and is retried at the next tick.
  const failed = await a.failedJobLogs(run.id, Math.floor(CI_EXCERPT_MAX / 3));
  let text = failed
    .map((j) => `== ${j.name} (${j.conclusion ?? j.status}) ==\n${j.excerpt || "(empty log)"}`)
    .join("\n\n");
  if (text.trim() === "") text = `Run "${run.name}" failed: ${run.url}`;
  return text.slice(-CI_EXCERPT_MAX);
}

/**
 * Read the base branch of every listed repository that is due and report its
 * state; how many reports were sent. `say` tells a failure of one repository.
 */
export async function watchCi(
  c: Client,
  config: string,
  listed: CiRepo[],
  env: (name: string) => string | undefined,
  say: (line: string) => void,
  clock: () => number = Date.now,
  /** Told when the lane should look again: the nearest due time, at most `CI_CHECK_MS` away. */
  wake: (at: number) => void = () => {},
): Promise<number> {
  const state = load(config);
  let wakeAt = clock() + CI_CHECK_MS;
  const soonest = (at: number) => {
    if (at < wakeAt) wakeAt = at;
  };
  const next: State = {};
  let sent = 0;
  const seen = new Set<string>();
  for (const g of listed) {
    const key = `${g.project_id}/${g.repo}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const parsed = parseGitHubRepo(g.github);
    // No GitHub link: nothing is read, and nothing is kept.
    if (parsed === undefined) continue;
    const slug = `${parsed.owner}/${parsed.name}`;
    const kept = state[key]?.github === slug ? state[key] : undefined;
    const now = clock();
    if (kept !== undefined && !ciDue(g, kept.at, now)) {
      next[key] = kept;
      soonest(kept.at + g.ci_watch_interval_s * 1000);
      continue;
    }
    try {
      const api = env("HMU_GITHUB_API");
      const gh = env("HMU_GH");
      const a = actionsGithub(
        github({
          repo: slug,
          ...(api !== undefined ? { apiBase: api } : {}),
          ...(gh !== undefined ? { gh } : {}),
        }),
        slug,
      );
      // The release workflow on the awaited tags; a tag error is said and the tags are read at the next due time.
      try {
        sent += await watchTags(c, g.project_id, g.repo, slug, a, g.release_tags ?? []);
      } catch (e) {
        say(`Release tags of ${g.project}/${g.repo} not read: ${(e as Error).message}`);
      }
      const verdict = verdictOf(await a.branchRuns(g.branch), await a.branchCommits(g.branch));
      // No run yet, or the head is still running: nothing to say; looked at again at the next tick.
      if (verdict === undefined) {
        if (kept !== undefined) next[key] = kept;
        continue;
      }
      const body =
        verdict.state === "green"
          ? { branch: g.branch, state: "green", head_sha: verdict.head }
          : {
              branch: g.branch,
              state: "red",
              head_sha: verdict.head,
              first_red_sha: verdict.firstRed,
              last_green_sha: verdict.lastGreen,
              run_url: verdict.failed.url,
              excerpt: await excerptOf(a, verdict.failed),
            };
      await c.call(
        "POST",
        `/v1/worker/projects/${segment(g.project_id)}/repos/${segment(g.repo)}/ci/base`,
        { body },
      );
      sent += 1;
      next[key] = { github: slug, at: now };
      soonest(now + g.ci_watch_interval_s * 1000);
    } catch (e) {
      // Not counted toward the interval: the repository is read again at the next tick.
      if (kept !== undefined) next[key] = kept;
      say(`CI of ${g.project}/${g.repo} not read: ${(e as Error).message}`);
    }
  }
  wake(Math.max(wakeAt, clock()));
  if (JSON.stringify(next) !== JSON.stringify(state)) persist(config, FILE, JSON.stringify(next));
  return sent;
}
