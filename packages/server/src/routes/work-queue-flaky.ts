/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Flaky tests, as the Queue device of a repository reports them (no Rust
// counterpart): `POST …/queue/flaky` `{repo, ticket, pr_url?, tests}`. A test
// whose failed CI job passed on the one rerun of the same commit is marked
// flaky, and the first mark makes the test's one Request (in the group of the
// repository's worker team, else `#all`). A test that is marked already is
// only counted, so a Ticket that reports it twice, or another Ticket, makes
// no second Request. The Request-making code is shared with the worker route
// `ci/flaky` (work/flaky-requests.ts).

import { oneLine } from "@hitmeup/proto";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import type { AppState } from "../state.ts";
import { FlakyTests, makeFlakyRequests } from "../work/flaky-requests.ts";
import { mine } from "./work-queue-groups.ts";

const Req = z.object({
  repo: z.string(),
  /** The Ticket the failure was seen on, as the Queue names it (`site#1`). */
  ticket: z.string().max(200).nullish(),
  pr_url: z.string().max(500).nullish(),
  tests: FlakyTests,
});

/** `POST /v1/projects/{p}/queue/flaky`. */
export async function flakyRoute(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Req);
  const { ip, r } = mine(c, st, req.repo);
  const { items, made } = makeFlakyRequests(
    st,
    ip,
    r.name,
    req.ticket ?? null,
    req.tests,
    (name, check) =>
      [
        `The test "${name}" failed in CI and passed when the failed jobs were rerun on the same commit.`,
        check ? `Check: ${check}` : "",
        req.ticket ? `Seen on Ticket: ${oneLine(req.ticket)}` : "",
        req.pr_url ? `Pull request: ${req.pr_url}` : "",
      ]
        .filter((l) => l !== "")
        .join("\n"),
  );
  if (made) notify(st.hub, ip.project.id);
  return c.json({ items });
}
