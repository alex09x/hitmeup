/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The federation pass (hitmeup-server fed/replica.rs pull_all): for each
// project, each replica catches up from its owner, its waiting joins are
// fenced, and its seat list goes to the owner; then what the project owes
// its peers goes out (the delegation and the ask outboxes; proposals and DM
// copies join it as they are ported), and imported wakes held for a full inbox come when it
// has room. One pass at a time per server.

import { promoteHeldWakes } from "@hitmeup/store/src/project/held-wakes.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { replicaGroups } from "@hitmeup/store/src/project/replica.ts";
import { listProjects } from "@hitmeup/store/src/server/projects.ts";
import { notify } from "../hub.ts";
import { getProjectDb } from "../projects.ts";
import { type AppState, now } from "../state.ts";
import { fencePending } from "./admission.ts";
import { pushAsks } from "./ask-push.ts";
import { pushAll } from "./delegation.ts";
import { pushDms } from "./dm.ts";
import { sendAll } from "./proposals.ts";
import { pullOnce } from "./replica.ts";
import { sendSeats } from "./replica-seats.ts";
import { pushRevokes } from "./revoke-push.ts";

/** How often the pass runs (Ticks::replica). */
export const FED_MS = 2_000;

const running = new WeakMap<AppState, Promise<number>>();

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The replicas of `db`: pull, fence, seats; positions applied. */
async function replicas(st: AppState, db: ProjectDb): Promise<number> {
  let n = 0;
  for (const r of replicaGroups(db)) {
    try {
      n += await pullOnce(st, db, r);
    } catch (e) {
      console.warn(`replica pull failed (group ${r.group_id} of ${r.owner_project_id}): ${why(e)}`);
    }
    try {
      if ((await fencePending(st, db, r)) > 0) notify(st.hub, db.projectId);
    } catch {
      // Joins wait for the owner's fence.
    }
    try {
      await sendSeats(st, db, r);
    } catch {
      // The seat list is sent again later.
    }
  }
  return n;
}

async function run(st: AppState): Promise<number> {
  let n = 0;
  for (const p of listProjects(st.db)) {
    let db: ProjectDb;
    try {
      db = getProjectDb(st.projects, p.id);
    } catch {
      continue;
    }
    n += await replicas(st, db);
    // Members' posts into replicas (and DMs kept elsewhere) go to their keepers.
    await sendAll(st, db);
    // This project's DM copies go to the peers.
    await pushDms(st, db);
    await pushAll(st, p, db);
    // The asks between projects: offers, messages, states and outcomes.
    await pushAsks(st, p, db);
    // Notices of the links we revoked, until their peers have them.
    await pushRevokes(st, db);
    // Imported wakes held for a full inbox come when it has room; a failure is not "no work".
    try {
      const limits = {
        inbox_wake: st.msgLimits.inboxWake,
        urgent_reserve: st.msgLimits.inboxUrgentReserve,
      };
      if (promoteHeldWakes(db, limits, now(st)) > 0) notify(st.hub, db.projectId);
    } catch (e) {
      console.error(`project ${db.projectId}: held imported wakes not promoted: ${why(e)}`);
    }
  }
  return n;
}

/** One federation pass (positions applied); a pass already running is waited for instead of starting another. */
export function fedPass(st: AppState): Promise<number> {
  const busy = running.get(st);
  if (busy !== undefined) return busy;
  const p = run(st)
    .catch((e) => {
      console.warn("federation pass failed:", e);
      return 0;
    })
    .finally(() => running.delete(st));
  running.set(st, p);
  return p;
}
