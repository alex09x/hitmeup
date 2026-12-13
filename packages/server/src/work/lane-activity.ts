/*
 * hitmeup — worker lane activity on the board and in queue stats
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { LANE_HOUR_MS } from "@hitmeup/proto";
import { workerTeams } from "@hitmeup/store/src/project/worker-team.ts";
import type { ServerDb } from "@hitmeup/store/src/server/index.ts";
import { worker } from "@hitmeup/store/src/server/workers.ts";
import type { InProject } from "../projects.ts";
import { DRAINING_FRESH_MS } from "./worker-draining.ts";

export function laneActivity(server: ServerDb, ip: InProject, now: number, repo?: string) {
  const teams = workerTeams(ip.db, null, null);
  const count = (events: number[]) =>
    events.filter((t) => t > now - LANE_HOUR_MS && t <= now).length;
  const lanes = [];
  let idle_passes = 0;
  let runs_taken = 0;
  for (const id of new Set(teams.map((team) => team.worker_id))) {
    const m = worker(server, id);
    if (m === null || m.revoked_at !== null) continue;
    const fresh = m.last_seen_at !== null && now - m.last_seen_at <= DRAINING_FRESH_MS;
    const refusals = new Set<string>();
    for (const a of m.report?.lane_activity ?? []) {
      if (a.project_id !== ip.db.projectId || (repo !== undefined && repo !== a.repo)) continue;
      if (!teams.some((team) => team.worker_id === id && team.team.repo.name === a.repo)) continue;
      const idle = count(a.idle);
      const taken = count(a.taken);
      const reason = JSON.stringify([a.repo, a.role, a.why]);
      const why = fresh && !refusals.has(reason) ? a.why : undefined;
      if (why !== undefined) refusals.add(reason);
      if (idle === 0 && taken === 0 && why === undefined) continue;
      lanes.push({
        worker: m.name,
        repo: a.repo,
        role: a.role,
        lane: a.lane,
        idle_passes: idle,
        runs_taken: taken,
        why,
      });
      idle_passes += idle;
      runs_taken += taken;
    }
  }
  return { idle_passes, runs_taken, lanes };
}
