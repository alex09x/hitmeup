/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board's own sweep (hitmeup-server work/runs.rs `sweep`): every
// SWEEP_MS, claims and planning Runs that were not renewed are retired, the
// Queue admits what it may, and a review no reviewer can take goes to a
// person. A Runner's own next claim does the first for its project at once.

import { listProjects } from "@hitmeup/store/src/server/projects.ts";
import { notify } from "../hub.ts";
import { getProjectDb } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import { expireLeads } from "./lead-expire.ts";
import { admit, maintain, reviewRoster } from "./queue.ts";
import { expireOverdue } from "./runs-core.ts";
import { expirePlanReviews, expire as expireShapes } from "./shape.ts";

/** How often claims that were not renewed are looked for. */
export const SWEEP_MS = 30_000;

/** One pass over every project; one that fails does not stop the others. */
export function sweepRuns(st: AppState): void {
  const now = stNow(st);
  const limits = st.msgLimits;
  for (const p of listProjects(st.db)) {
    try {
      const db = getProjectDb(st.projects, p.id);
      const n =
        maintain(p.id, "expire runs", () => expireOverdue(p, db, limits, now)) +
        maintain(p.id, "expire shape runs", () => expireShapes(p, db, limits, now)) +
        maintain(p.id, "expire plan reviews", () => expirePlanReviews(p, db, limits, now)) +
        maintain(p.id, "expire lead runs", () => expireLeads(db, now)) +
        maintain(p.id, "admit Queue", () => admit(p, db, limits, now)) +
        maintain(p.id, "review roster", () => reviewRoster(p, db, limits, now, null));
      if (n > 0) notify(st.hub, p.id);
    } catch (e) {
      console.warn(`overdue runs were not swept (${p.id}):`, e);
    }
  }
}

/** Run the sweep every SWEEP_MS until the server stops; the stop function. */
export function startRunSweep(st: AppState): () => void {
  const t = setInterval(() => {
    if (!st.stopping) sweepRuns(st);
  }, SWEEP_MS);
  return () => clearInterval(t);
}
