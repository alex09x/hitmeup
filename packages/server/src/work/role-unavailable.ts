/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A role of the project's team that the machine could not install: the board
// says that work stands because of it, and why. Nothing is stored: each board
// read looks at the latest machine reports, so the blocker goes with the
// report entry (the role installs again).

import type { ServerDb } from "@hitmeup/store";
import { workerTeams } from "@hitmeup/store/src/project/worker-team.ts";
import { worker } from "@hitmeup/store/src/server/workers.ts";
import type { InProject } from "../projects.ts";

/** One blocker of the board: the role (wire name of the report), the reason, the line to show. */
export interface RoleBlocker {
  kind: "role_unavailable";
  role: string;
  repo: string;
  why: string;
  text: string;
}

export const blockerText = (role: string, why: string): string =>
  `Work is stopped: the ${role} role is unavailable: ${why}`;

/** The roles of this project's teams that their machines report as unavailable. */
export function unavailableRoles(server: ServerDb, ip: InProject): RoleBlocker[] {
  const out: RoleBlocker[] = [];
  const seen = new Set<string>();
  for (const a of workerTeams(ip.db, null, null)) {
    const m = worker(server, a.worker_id);
    if (m === null || m.revoked_at !== null) continue;
    for (const u of m.report?.unavailable ?? []) {
      if (u.project_id !== ip.db.projectId || u.repo !== a.team.repo.name) continue;
      const key = `${a.worker_id}\0${u.repo}\0${u.role}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        kind: "role_unavailable",
        role: u.role,
        repo: u.repo,
        why: u.why,
        text: blockerText(u.role, u.why),
      });
    }
  }
  return out;
}
