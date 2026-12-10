/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker prune [--project P]` (no Rust counterpart): the one-off Run
// branch cleanup on a machine where the Queue is a worker role. The role's key
// exists only inside its worker slot, so `queue prune --as` cannot reach it;
// this runs the same prune-only pass in each Queue slot of the machine.

import { join } from "node:path";
import type { Env } from "./env.ts";
import { fail } from "./failure.ts";
import { Stop } from "./host-stop.ts";
import { loadLimits } from "./route-config.ts";
import { local } from "./worker-auth.ts";
import { address, type InstallSlot, installedSlots } from "./worker-install.ts";
import { roleKey } from "./worker-slot-compare.ts";
import { drivePrune } from "./worker-supervisor.ts";

const TALLY = "Run branches:";

/** The Queue roles installed on this machine: one per role, the last installed; with `project`, only that project's. */
function queueSlots(config: string, project: string | undefined): InstallSlot[] {
  const last = new Map<string, InstallSlot>();
  for (const s of installedSlots(config)) last.set(roleKey(s), s);
  const queues = [...last.values()].filter((s) => s.role.role === "queue");
  if (project === undefined) return queues;
  const named = queues.filter((s) => s.grant.project === project || s.grant.project_id === project);
  if (named.length === 0)
    throw local(`Project ${project} has no Queue role on this machine; nothing to prune.`);
  return named;
}

/** Prune the Run branches in each Queue slot; one line per project, a failed project said and the exit non-zero after the others were tried. */
export async function workerPrune(env: Env, project: string | undefined): Promise<void> {
  const slots = queueSlots(env.configDir, project);
  if (slots.length === 0) {
    env.out("No project has a Queue role on this machine.\n");
    return;
  }
  const worktrees = loadLimits(env.configDir, env.var).worktrees;
  const failed: string[] = [];
  for (const s of slots) {
    const tally: string[] = [];
    const quiet: Env = {
      ...env,
      out: (t) => {
        if (t.startsWith(TALLY)) tally.push(t.trimEnd());
        else env.out(t);
      },
    };
    try {
      await drivePrune(
        quiet,
        s,
        worktrees === undefined ? undefined : join(worktrees, s.grant.project),
        new Stop(false),
      );
      env.out(`${s.grant.project}: ${tally.join(" ") || "Run branches: nothing reported"}\n`);
    } catch (e) {
      failed.push(address(s));
      env.out(`${s.grant.project}: prune failed. ${(e as Error).message}\n`);
    }
  }
  if (failed.length > 0)
    throw fail("client.prune", `Run branch cleaning failed for: ${failed.join(", ")}.`);
}
