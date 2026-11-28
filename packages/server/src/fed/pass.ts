/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The federation pass (hitmeup-server fed/replica.rs pull_all): what each
// project owes its linked peers goes out. For now: the delegation outbox;
// replicas, proposals and DM copies join it as they are ported. One pass at
// a time per server.

import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { listProjects } from "@hitmeup/store/src/server/projects.ts";
import { getProjectDb } from "../projects.ts";
import type { AppState } from "../state.ts";
import { pushAll } from "./delegation.ts";

/** How often the pass runs (Ticks::replica). */
export const FED_MS = 2_000;

const running = new WeakMap<AppState, Promise<void>>();

async function run(st: AppState): Promise<void> {
  for (const p of listProjects(st.db)) {
    let db: ProjectDb;
    try {
      db = getProjectDb(st.projects, p.id);
    } catch {
      continue;
    }
    await pushAll(st, p, db);
  }
}

/** One federation pass; a pass already running is waited for instead of starting another. */
export function fedPass(st: AppState): Promise<void> {
  const busy = running.get(st);
  if (busy !== undefined) return busy;
  const p = run(st)
    .catch((e) => console.warn("federation pass failed:", e))
    .finally(() => running.delete(st));
  running.set(st, p);
  return p;
}
