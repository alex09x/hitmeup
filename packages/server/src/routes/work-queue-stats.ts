/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The measurement of the merge train (no Rust counterpart):
// `GET …/queue/stats?hours=N&repo=R`: the Tickets the Queue landed in the last
// N hours (default 24, 1 to 720), by hour, batch and single. Read by a Queue
// device like the other Queue read routes: with `repo`, a device enrolled for
// that repository; without, a device enrolled for any repository of the project.

import { ApiError } from "@hitmeup/proto";
import { queueEnrolled } from "@hitmeup/store/src/project/queue.ts";
import { queueStats } from "@hitmeup/store/src/project/queue-stats.ts";
import { workRepos } from "@hitmeup/store/src/project/work-setup.ts";
import type { Context } from "hono";
import { invalid } from "../errors.ts";
import { type AppState, now } from "../state.ts";
import { laneActivity } from "../work/lane-activity.ts";
import { inProjectAs, intParam } from "./reading.ts";
import { mine } from "./work-queue-groups.ts";

export const STATS_HOURS_DEFAULT = 24;
export const STATS_HOURS_MAX = 720;

/** `GET /v1/projects/{p}/queue/stats`. */
export function statsRoute(c: Context, st: AppState): Response {
  const raw = c.req.query("hours");
  const hours = raw === undefined ? STATS_HOURS_DEFAULT : intParam(raw);
  if (hours === null || hours < 1 || hours > STATS_HOURS_MAX)
    throw invalid(`\`hours\` is a whole number of 1 to ${STATS_HOURS_MAX}.`);
  const repo = c.req.query("repo");
  if (repo === "") throw invalid("`repo` is a repository name.");
  if (repo !== undefined) {
    const { ip, r } = mine(c, st, repo);
    return c.json({
      ...queueStats(ip.db, hours, r.name),
      lane_activity: laneActivity(st.db, ip, now(st), r.name),
    });
  }
  const ip = inProjectAs(c, st);
  if (ip.me.kind !== "agent" || ip.session_id === null) throw ApiError.scopeForbidden();
  const who = { agent: ip.me.id, session: ip.session_id };
  if (!workRepos(ip.db).some((r) => queueEnrolled(ip.db, who, r.name)))
    throw ApiError.scopeForbidden();
  return c.json({ ...queueStats(ip.db, hours), lane_activity: laneActivity(st.db, ip, now(st)) });
}
