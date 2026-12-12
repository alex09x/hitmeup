/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A worker of the project's teams that hands over for a deploy and waits for
// lanes still running: the board says so, with what holds it. Nothing is
// stored: each board read looks at the latest machine reports, and a report
// older than DRAINING_FRESH_MS no longer counts, so a killed worker's blocker
// does not stay.

import type { DrainHold } from "@hitmeup/proto";
import type { ServerDb } from "@hitmeup/store";
import { workerTeams } from "@hitmeup/store/src/project/worker-team.ts";
import { worker } from "@hitmeup/store/src/server/workers.ts";
import type { InProject } from "../projects.ts";

/** How long a report with `draining` counts, in ms. */
export const DRAINING_FRESH_MS = 2 * 60 * 1000;

/** At most this many holds are named in the text. */
const NAMED_MAX = 5;

/** One blocker of the board: the worker and the line to show. */
export interface DrainingBlocker {
  kind: "worker_draining";
  worker: string;
  text: string;
}

const hold = (h: DrainHold): string =>
  [h.lane, h.project, h.id].filter((p) => p !== undefined && p !== "").join(" ");

/** The line for worker `name` waiting for `holds` (already limited to this project). */
export function drainingText(name: string, holds: DrainHold[]): string {
  const head = `The worker ${name} is handing over for a deploy`;
  if (holds.length === 0) return `${head}.`;
  const named = holds.slice(0, NAMED_MAX).map(hold).join(", ");
  const more = holds.length > NAMED_MAX ? ` and ${holds.length - NAMED_MAX} more` : "";
  return `${head} and waits for: ${named}${more}`;
}

/** The workers of this project's teams that report they are draining, with a fresh report. */
export function workersDraining(
  server: ServerDb,
  ip: InProject,
  now: number,
  freshMs: number = DRAINING_FRESH_MS,
): DrainingBlocker[] {
  const out: DrainingBlocker[] = [];
  const seen = new Set<string>();
  for (const a of workerTeams(ip.db, null, null)) {
    if (seen.has(a.worker_id)) continue;
    seen.add(a.worker_id);
    const m = worker(server, a.worker_id);
    const draining = m?.report?.draining;
    if (m === null || m.revoked_at !== null || draining === undefined) continue;
    if (m.last_seen_at === null || now - m.last_seen_at > freshMs) continue;
    const mine = draining.holds.filter(
      (h) => h.project === undefined || h.project === ip.project.name,
    );
    out.push({ kind: "worker_draining", worker: m.name, text: drainingText(m.name, mine) });
  }
  return out;
}
