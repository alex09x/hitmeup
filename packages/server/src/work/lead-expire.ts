/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The expiry of lead Runs that were not renewed: each counts as a lead round,
// and the next round opens, or the Ticket waits for a person when its rounds
// are used. Part of the board's sweep and of every lead claim.

import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { workLeadExpire, workLeadOverdue } from "@hitmeup/store/src/project/lead-runs.ts";

/** Expire the lead Runs whose lease ended. How many. */
export function expireLeads(db: ProjectDb, now: number): number {
  let n = 0;
  for (const run of workLeadOverdue(db, now)) {
    if (workLeadExpire(db, run.id)) n += 1;
  }
  return n;
}
