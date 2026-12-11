/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A changed recipe put into use, and what a role's agent left before the
// worker took it (crates/hmu/src/worker_refresh.rs and worker_legacy.rs).

import { existsSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import * as keys from "./agentkey.ts";
import { hostConfigPath, loadHostConfig } from "./host-config.ts";
import { queuePolicyPath, readQueuePolicy } from "./queue-policy.ts";
import { loadRunnerConfig, runnerConfigPath, runnerStateDir } from "./runner-config.ts";
import {
  address,
  type InstallSlot,
  installedSlots,
  journals,
  policyPath,
} from "./worker-install.ts";
import type { Role } from "./worker-policy.ts";
import type { Machine } from "./worker-state.ts";

const hasFiles = (p: string) => {
  try {
    return readdirSync(p).length > 0;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
};

// worker_refresh.rs: a changed recipe put into use.

/** The installed role files of `role` running recipe `recipe`; a role with unfinished work refuses. */
export const ready = (config: string, role: Role, recipe: string) =>
  matching(config, (s) => s.role.role === role && s.role.recipe === recipe);

/** The installed role files of `role` in `project` (its name or id), for `--override`. */
export const readyIn = (config: string, project: string, role: Role) =>
  matching(
    config,
    (s) =>
      s.role.role === role &&
      [s.grant.project, s.grant.project_id].some((p) => p.toLowerCase() === project.toLowerCase()),
  );

function matching(config: string, wantedSlot: (s: InstallSlot) => boolean): string[] {
  const out: string[] = [];
  for (const s of installedSlots(config).filter(wantedSlot)) {
    if (journals(config, s)) {
      throw new Error(
        `${address(s)} has unfinished work with the old recipe. Run \`hmu worker run --once\` until it ends, then run this command again. Nothing changed.`,
      );
    }
    const path = policyPath(config, s);
    if (existsSync(path)) out.push(path);
  }
  return out;
}

/** Move `paths` aside: `<name>.json.replaced-<unix ms>`. */
export function retire(paths: string[]): void {
  const now = Date.now();
  for (const p of paths) renameSync(p, `${p}.replaced-${now}`);
}

// worker_legacy.rs: what a role's agent left before the worker took it.

export function nativePolicy(config: string, s: InstallSlot): string {
  const [p, a] = [s.grant.project, s.role.agent];
  if (s.role.role === "chat") return hostConfigPath(config, p, a);
  if (s.role.role === "queue") return queuePolicyPath(config, p, a);
  return runnerConfigPath(config, p, a);
}

function recover(s: InstallSlot): string {
  const command = {
    chat: "host",
    queue: "queue",
    shape: "runner --shape",
    build: "runner",
    review: "runner",
  }[s.role.role];
  return `Legacy journals require the old device; run exactly: HMU_WORKER_RECOVER_ONLY=1 hmu --as ${address(s)} ${command} --once`;
}

/** A native identity and its journals do not stand in the way of the worker's role. */
export function checkLegacy(config: string, m: Machine, s: InstallSlot): void {
  const native = nativePolicy(config, s);
  if (existsSync(join(config, "agents", s.grant.project, `${s.role.agent}.json`))) {
    const k = keys.load(config, s.grant.project, s.role.agent);
    if (k === undefined) throw new Error("Missing native key.");
    if (
      k.server !== m.server ||
      k.server_id !== m.server_id ||
      k.project_id !== s.grant.project_id ||
      k.agent_id !== s.role.agent_id ||
      k.project !== s.grant.project ||
      k.agent !== s.role.agent
    ) {
      throw new Error("Native identity differs from the authorized role; it was not replaced.");
    }
  }
  const dirs: string[] = [];
  if (s.role.role === "chat") {
    if (existsSync(native)) loadHostConfig(native, s.role.agent_id);
    dirs.push(join(config, "host", `${s.role.agent_id}.answers`));
  } else if (s.role.role === "queue") {
    if (existsSync(native)) readQueuePolicy(native, s.role.agent_id);
    const state = join(config, "queue-state", s.grant.project, s.role.agent);
    if (["observed.json", "intent.json", "claim.json"].some((f) => existsSync(join(state, f))))
      throw new Error(recover(s));
    dirs.push(join(state, "cleanup"));
  } else {
    const fallback = runnerStateDir(config, s.grant.project, s.role.agent);
    const state = existsSync(native)
      ? (loadRunnerConfig(native, s.role.agent_id).state_dir ?? fallback)
      : fallback;
    if (
      ["claim.json", "shape-claim.json", "plan-review-claim.json", "lead-claim.json"].some((f) =>
        existsSync(join(state, f)),
      )
    )
      throw new Error(recover(s));
    dirs.push(join(state, "runs"));
  }
  if (dirs.some(hasFiles)) throw new Error(recover(s));
}
