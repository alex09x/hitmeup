/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `POST /v1/worker/projects/{p}/repos/{name}/ci/flaky` (no Rust counterpart):
// the machine's CI watcher reports the tests that failed on the push run of the
// base branch head and passed when the failed jobs were rerun on the same
// commit. Same auth and repository checks as `ci/base`. One Request per test,
// made by the code the Queue's `queue/flaky` route uses; a test that is marked
// already is only counted.

import { ApiError, parseGitHubRepo } from "@hitmeup/proto";
import { workRepoLink } from "@hitmeup/store/src/project/work-repo-link.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import { name } from "../routes/work-setup.ts";
import type { AppState } from "../state.ts";
import { FlakyTests, makeFlakyRequests } from "../work/flaky-requests.ts";
import { adminOf } from "./groupers.ts";

const Req = z.object({
  head_sha: z.string().regex(/^[0-9a-f]{40}$/),
  /** The same commit passed in its pull_request run. */
  pr_passed: z.boolean().nullish(),
  tests: FlakyTests,
});

/** `POST /v1/worker/projects/{p}/repos/{name}/ci/flaky`. */
export async function flaky(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Req);
  const n = name(c.req.param("name") ?? "", "name");
  const ip = adminOf(c, st);
  const github = workRepoLink(ip.db, n)?.github;
  if (github === null || github === undefined || parseGitHubRepo(github) === undefined)
    throw ApiError.addressNotFound(`GitHub link of repository ${n}`);
  const { items, made } = makeFlakyRequests(st, ip, n, null, req.tests, (test, check) =>
    [
      `The test "${test}" failed on the push run of the base branch at commit ${req.head_sha} and passed when the failed jobs were rerun on the same commit.`,
      check ? `Check: ${check}` : "",
      req.pr_passed === true ? "The same commit passed in its pull_request run." : "",
    ]
      .filter((l) => l !== "")
      .join("\n"),
  );
  if (made) notify(st.hub, ip.project.id);
  return c.json({ items });
}
