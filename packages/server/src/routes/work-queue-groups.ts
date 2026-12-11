/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end of a group, as the Queue device of its repository sees it (no Rust
// counterpart):
// - `POST …/queue/groups` `{repo}`: what each group of the repository needs
//   from the Queue now (read the diff, open the PR, wait for the CI, merge,
//   close the issues), with the repository's binding;
// - `POST …/queue/groups/{code}/report` `{repo, report}`: the Queue reports a
//   step. A step already reported, or about a head that is no longer the
//   group's, changes nothing (`applied: false`); a step out of order is
//   refused (`work.rule`).

import { ApiError, groups } from "@hitmeup/proto";
import { StoreError } from "@hitmeup/store/src/error.ts";
import { projectPause } from "@hitmeup/store/src/project/pause.ts";
import { queueEnrolled } from "@hitmeup/store/src/project/queue.ts";
import { endJobs, endReport, sweepEnds } from "@hitmeup/store/src/project/request-groups-end.ts";
import { projectSettings } from "@hitmeup/store/src/project/settings.ts";
import { workRepos } from "@hitmeup/store/src/project/work-setup.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import type { AppState } from "../state.ts";
import { inProjectAs } from "./reading.ts";

const Req = z.object({ repo: z.string() });
const Report = z.object({ repo: z.string(), report: groups.EndReport });

/** The device's repository, or the refusal of a device that is not the Queue of it. */
export function mine(c: Context, st: AppState, repo: string) {
  const ip = inProjectAs(c, st);
  if (ip.me.kind !== "agent" || ip.session_id === null) throw ApiError.scopeForbidden();
  const who = { agent: ip.me.id, session: ip.session_id };
  if (!queueEnrolled(ip.db, who, repo)) throw ApiError.scopeForbidden();
  const r = workRepos(ip.db).find((x) => x.name.toLowerCase() === repo.toLowerCase());
  if (r === undefined) throw new StoreError({ kind: "not_found" });
  return { ip, r };
}

/** `POST /v1/projects/{p}/queue/groups`. */
export async function endJobsRoute(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Req);
  const { ip, r } = mine(c, st, req.repo);
  const paused = projectPause(ip.db) !== null;
  if (!paused && sweepEnds(ip.db) > 0) notify(st.hub, ip.project.id);
  return c.json({
    repo: { name: r.name, url: r.url, base: r.base },
    full_test: projectSettings(ip.db).group_full_test,
    jobs: paused ? [] : endJobs(ip.db, r.name),
  });
}

/** `POST /v1/projects/{p}/queue/groups/{code}/report`. */
export async function endReportRoute(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Report, 4 * 1024 * 1024);
  const { ip, r } = mine(c, st, req.repo);
  const done = endReport(ip.db, r.name, c.req.param("code") ?? "", req.report, ip.me.id);
  if (done.applied) notify(st.hub, ip.project.id);
  return c.json(done);
}
