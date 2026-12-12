/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The place of a group merge Run: the role file, the state folder and the
// address it runs under. Taken the way a build Ticket of the same project takes
// its role: first the installed build-role slots of the project (the binding,
// the slot's policy file, the role state folder, the address of the slot's
// agent), then the old runner/<project>/*.json files. The first place whose
// repository, profile and trust allow the job is used.

import type { GroupMergeJob } from "@hitmeup/proto";
import { configsOf } from "./repo-places.ts";
import { loadRunnerConfig, type RunnerConfig, runnerStateDir } from "./runner-config.ts";
import { mergeDenied } from "./runner-group-merge.ts";
import {
  address,
  binding,
  type InstallSlot,
  installedSlots,
  policyPath,
  roleState,
} from "./worker-install.ts";
import { agentReference, bindings } from "./worker-state.ts";

/** Where a merge Run of the job runs. */
export interface MergePlace {
  cfg: RunnerConfig;
  /** The Run's state folder. */
  state: string;
  /** The agent's address. */
  addr: string;
}

const NO_FILE = "no role file of the project";

/** Why the build slot `s` is no place for `job`, or the place itself. */
function slotPlace(config: string, s: InstallSlot, job: GroupMergeJob): MergePlace | string {
  const b = binding(s);
  const bound = bindings(config).some(
    (x) =>
      x.project === b.project &&
      x.project_id === b.project_id &&
      x.agent === b.agent &&
      x.agent_id === b.agent_id &&
      x.device_id === b.device_id,
  );
  if (!bound) return `the build slot ${address(s)} has no binding on this machine`;
  if (agentReference(config, b.project, b.agent) === undefined)
    return `the build slot ${address(s)} has no agent reference on this machine`;
  let cfg: RunnerConfig;
  try {
    cfg = loadRunnerConfig(policyPath(config, s), s.role.agent_id);
  } catch (e) {
    return `the policy of the build slot ${address(s)} cannot be used: ${(e as Error).message}`;
  }
  const denied = mergeDenied(cfg, job);
  if (denied !== undefined) return denied;
  return { cfg, state: cfg.state_dir ?? roleState(config, s), addr: address(s) };
}

/** The place for `job`, or the reason none fits (the slots' first, then the old files'). */
export function mergePlace(config: string, job: GroupMergeJob): MergePlace | { why: string } {
  let why: string | undefined;
  try {
    for (const s of installedSlots(config)) {
      if (s.grant.project !== job.project || s.role.role !== "build") continue;
      const p = slotPlace(config, s, job);
      if (typeof p !== "string") return p;
      why ??= p;
    }
  } catch (e) {
    why = `the installed roles cannot be read: ${(e as Error).message}`;
  }
  const places = configsOf(config, job.project);
  const cfg = places.find((p) => mergeDenied(p, job) === undefined);
  if (cfg !== undefined) {
    return {
      cfg,
      state: cfg.state_dir ?? runnerStateDir(config, job.project, cfg.agent_id),
      addr: `${job.project}/builder`,
    };
  }
  const first = places[0];
  return { why: why ?? (first === undefined ? NO_FILE : (mergeDenied(first, job) ?? NO_FILE)) };
}
