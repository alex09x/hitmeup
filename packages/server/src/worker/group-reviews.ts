/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The group review's routes for the machine (no Rust counterpart). The
// machine acts for its account, which must own or administer the project:
// - `GET /v1/worker/group-review-jobs`: every group of those projects whose
//   whole diff against the base waits for a verdict (the Queue read it from
//   Git and reported it), with the run time limit of the reviewer role and
//   the project's rules;
// - `POST /v1/worker/projects/{p}/groups/{code}/review` `{head, pass, findings}`:
//   the verdict on the head the diff was read at. A pass lets the Queue open
//   the group's PR; findings go back as fixes to the Tickets they concern. A
//   verdict on another head, or a second one, changes nothing.

import { ApiError, groups } from "@hitmeup/proto";
import { projectPause } from "@hitmeup/store/src/project/pause.ts";
import { reviewJobs, reviewVerdict } from "@hitmeup/store/src/project/request-groups-end.ts";
import { listMemberships } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { jsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import { isAdmin, resolveMember } from "../projects.ts";
import type { AppState } from "../state.ts";
import { rulesBlock } from "../work/rules.ts";
import { runLimit } from "../work/run-limit.ts";
import { workerCaller, workerLive } from "./auth.ts";
import { adminOf } from "./groupers.ts";

/** `GET /v1/worker/group-review-jobs`. */
export function jobs(c: Context, st: AppState): Response {
  const who = workerCaller(c.req.raw.headers, st);
  if (!workerLive(st, who)) throw ApiError.authInvalid();
  const items: Record<string, unknown>[] = [];
  for (const m of listMemberships(st.db, who.account_id)) {
    const ip = resolveMember(st.db, st.projects, who.account_id, m.project_id);
    if (ip === null || ip.project.state !== "active" || !isAdmin(ip.me) || ip.me.paused_at !== null)
      continue;
    if (projectPause(ip.db) !== null) continue;
    for (const g of reviewJobs(ip.db)) {
      items.push({
        project: ip.project.name,
        project_id: ip.project.id,
        ...g,
        ...runLimit(ip, "reviewer"),
        ...rulesBlock(ip.db),
      });
    }
  }
  return c.json({ items });
}

/** `POST /v1/worker/projects/{p}/groups/{code}/review`. */
export async function verdict(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, groups.ReviewVerdict, 1024 * 1024);
  const ip = adminOf(c, st);
  const done = reviewVerdict(ip.db, c.req.param("code") ?? "", req, ip.me.id);
  if (done.applied) notify(st.hub, ip.project.id);
  return c.json(done);
}
