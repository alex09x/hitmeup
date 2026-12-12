/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The stand side of `hmu pace-verify`: the deploy step is the `deploy` command
// of the project's `deploy_rule` setting (approved on this machine like any
// deploy of the worker), and the limits source is this machine's own limits
// report, the one `hmu worker report` publishes.

import { spawnSync } from "node:child_process";
import type { Env } from "./env.ts";
import { Failure } from "./failure.ts";
import type { LimitReading } from "./pace-verify-cmd.ts";
import { guardHistory } from "./route-history-guard.ts";
import { addLimits } from "./route-limits.ts";
import { login, machine } from "./worker-auth.ts";
import { refresh } from "./worker-catalog.ts";
import { ruleOf } from "./worker-deploy-cmd.ts";
import { runDeployStep } from "./worker-deploy-exec.ts";
import { notApproved } from "./worker-deploy-trust.ts";
import { loadPolicy, report } from "./worker-policy.ts";

const fail = (message: string, code: string) => new Failure(1, message, code);

/** The stand deploy step of `project`: its deploy rule's `deploy` command, run in the current folder. */
export async function standDeploy(env: Env, project: string): Promise<() => Promise<void>> {
  const rule = await ruleOf(env, project);
  if (rule === undefined)
    throw fail(`Project ${project} has no deploy rule in its settings.`, "pace_no_deploy_rule");
  const why = notApproved(loadPolicy(env.configDir).trust, project, rule);
  if (why !== undefined) throw fail(why, "pace_deploy_not_approved");
  return async () => {
    const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
    const commit = head.status === 0 ? head.stdout.trim() : "";
    const vars = { commit, repo: rule.repo ?? "", project };
    // The command runs without this machine's HMU_CONFIG_DIR: the limit history survives it.
    const r = await guardHistory(
      env.configDir,
      (l) => env.err(`${l}\n`),
      () => runDeployStep(rule.deploy, vars, { cwd: process.cwd() }),
    );
    if (r.outcome !== "ok")
      throw fail(`The stand deploy step ${r.outcome}:\n${r.log}`, "pace_deploy_failed");
  };
}

/** This machine's limits report, read as `hmu worker report` builds it. */
export function standLimits(env: Env): () => Promise<LimitReading[]> {
  return async () => {
    const [c] = await login(machine(env));
    const p = loadPolicy(env.configDir);
    const [catalog] = await refresh(c, env.configDir);
    const r = report(p);
    addLimits(r, env.configDir, catalog, p, Date.now());
    return Array.isArray(r.limits) ? (r.limits as LimitReading[]) : [];
  };
}
