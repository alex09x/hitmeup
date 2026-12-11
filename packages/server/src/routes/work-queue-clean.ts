/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Run branches of closed Requests, as the Queue device of a repository
// removes them (no Rust counterpart):
// - `POST …/queue/cleanup` `{repo}`: for each closed Request not yet cleaned,
//   the branches `hmu/<ticket>/<run>` of all its Tickets, with `held` marks;
// - `POST …/queue/cleanup/{code}/done` `{repo}`: the Queue reports a Request
//   cleaned, and it is not listed again (`applied: false` when it was
//   reported before; a Request that is unknown or not closed is refused,
//   `work.rule`).

import { runClean } from "@hitmeup/proto";
import { projectPause } from "@hitmeup/store/src/project/pause.ts";
import { closedRunBranches, reportCleaned } from "@hitmeup/store/src/project/run-branches.ts";
import type { Context } from "hono";
import { jsonBody } from "../body.ts";
import type { AppState } from "../state.ts";
import { mine } from "./work-queue-groups.ts";

/** `POST /v1/projects/{p}/queue/cleanup`. */
export async function listRoute(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, runClean.CleanupRequest);
  const { ip, r } = mine(c, st, req.repo);
  const body: runClean.CleanupList = {
    requests: projectPause(ip.db) === null ? closedRunBranches(ip.db, r.name) : [],
  };
  return c.json(body);
}

/** `POST /v1/projects/{p}/queue/cleanup/{code}/done`. */
export async function doneRoute(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, runClean.CleanupRequest);
  const { ip, r } = mine(c, st, req.repo);
  const applied = reportCleaned(ip.db, r.name, c.req.param("code") ?? "", ip.me.id);
  const body: runClean.CleanupDone = { applied };
  return c.json(body);
}
