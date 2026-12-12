/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The CI state of a repository's base branch as the project board shows it,
// and the words of the urgent Request "fix main" that a red state opens (no
// Rust counterpart). The report route that keeps the state is
// `worker/ci.ts`.

import { CI_EXCERPT_MAX, type CiBaseView } from "@hitmeup/proto";
import { type CiBase, ciBases } from "@hitmeup/store/src/project/ci-base.ts";
import { ciRerunning } from "@hitmeup/store/src/project/ci-base-rerun.ts";
import { now as clock } from "@hitmeup/store/src/project/index.ts";
import { workRequest } from "@hitmeup/store/src/project/work.ts";
import type { InProject } from "../projects.ts";
import { rfc3339 } from "../secret.ts";
import { cut } from "./core.ts";

/** The title of the Request a red base branch opens. */
export const FIX_MAIN = "fix main";

/** The project route that serves the stored log of repository `repo`'s CI state. */
export const ciLogUrl = (project: string, repo: string): string =>
  `/v1/projects/${encodeURIComponent(project)}/repos/${encodeURIComponent(repo)}/ci/log`;

/** The text of the Request of a red period: the commits, the run and the excerpt of the failed jobs. */
export function fixMainText(b: CiBase): string {
  const head = [
    `The base branch ${b.branch} of repository ${b.repo} is red: CI fails at ${b.head_sha}.`,
    `First red commit: ${b.first_red_sha ?? b.head_sha}`,
    `Last green commit: ${b.last_green_sha ?? "not known"}`,
    `Checked by: ${b.source === "stand" ? "the stand's main check" : "GitHub CI"}`,
    ...(b.run_url === null ? [] : [`Failed run: ${b.run_url}`]),
    ...(b.rerun ? ["The failed jobs were rerun once and failed again."] : []),
    ...(b.pr_passed ? ["The same commit passed in its pull_request run."] : []),
  ];
  const excerpt = b.excerpt === null ? "" : cut(b.excerpt.trim(), CI_EXCERPT_MAX);
  return excerpt === ""
    ? head.join("\n")
    : `${head.join("\n")}\n\nLog excerpt of the failed jobs:\n${excerpt}`;
}

/**
 * The base branch state of each repository that has reported: green, or red with its commits
 * and run link; and the head whose failed jobs are being rerun while the Queue holds.
 */
export function baseCiView(ip: InProject): CiBaseView[] {
  const now = clock(ip.db);
  return ciBases(ip.db).map((b) => {
    const request =
      b.state === "red" && b.request_id !== null ? workRequest(ip.db, b.request_id) : null;
    const hold = ciRerunning(ip.db, b.repo, b.branch, now);
    return {
      repo: b.repo,
      branch: b.branch,
      state: b.state,
      head_sha: b.head_sha,
      first_red_sha: b.first_red_sha,
      last_green_sha: b.last_green_sha,
      run_url: b.run_url,
      source: b.source,
      has_log: b.log !== null,
      log_url: b.log === null ? null : ciLogUrl(ip.project.name, b.repo),
      rerun: b.rerun,
      rerun_sha: b.rerun_sha,
      pr_passed: b.pr_passed,
      pr_passed_sha: b.pr_passed_sha,
      rerunning: hold?.head_sha ?? null,
      request: request?.code ?? null,
      changed_at: rfc3339(b.changed_at),
    };
  });
}
