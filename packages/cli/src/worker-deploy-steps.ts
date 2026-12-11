/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The steps of one deploy, in order: the migrations check in a fresh checkout
// of the commit, the deploy command, the liveness check. A step that fails ends
// the deploy and the rollback command runs; a migrations check that fails also
// skips the deploy command and the liveness check. The result is the final
// outcome with every step's bounded log, as the server's report takes it.
// Nothing here names a command, a path or an installation: all of it is the rule.

import type { deploys } from "@hitmeup/client";
import type { deploy } from "@hitmeup/proto";
import type { Git } from "./runner-git.ts";
import { withCheckout } from "./worker-deploy-checkout.ts";
import { type DeployVars, runDeployStep, type StepResult } from "./worker-deploy-exec.ts";

/** Where and how the steps run. */
export interface StepPlace {
  /** The git directory of the worker's shared clone of the repository; undefined when this machine has none. */
  store: string | undefined;
  /** The folder the deploy, liveness and rollback commands run in. */
  cwd: string;
  git: Git;
  /**
   * Where the commit comes from when the clone does not hold it yet: the
   * repository's configured address and base branch. Without it the clone is
   * all there is.
   */
  upstream?: { url: string; base: string };
  /** The limits of one step (tests make them small). */
  timeoutMs?: number;
  maxOutput?: number;
  /** The folder the fresh checkout is made under (the system's temporary one without it). */
  checkoutRoot?: string;
}

/** The report of a deploy that ran its steps. */
export interface Ended {
  outcome: deploys.DeployReportBody["outcome"];
  steps: deploys.DeployStep[];
  reason: string;
}

type Name = deploys.DeployStep["step"];

/** What a step said, with the exit status and a cut mark where the output lost its start. */
function textOf(r: StepResult): string {
  let log = r.log;
  if (r.truncated) log = `[the start of the output was left out]\n${log}`;
  if (r.outcome === "failed" && r.exit !== undefined)
    log += `${log === "" || log.endsWith("\n") ? "" : "\n"}[exit ${r.exit}]`;
  return log;
}

const stepOf = (step: Name, r: StepResult): deploys.DeployStep => ({
  step,
  outcome: r.outcome === "ok" ? "ok" : "failed",
  log: textOf(r),
});

const skipped = (step: Name, why: string): deploys.DeployStep => ({
  step,
  outcome: "skipped",
  log: why,
});

const failedStep = (step: Name, log: string): deploys.DeployStep => ({
  step,
  outcome: "failed",
  log,
});

/** Run one command with the place's limits. */
function run(argv: string[], vars: DeployVars, place: StepPlace, cwd: string): Promise<StepResult> {
  return runDeployStep(argv, vars, {
    cwd,
    ...(place.timeoutMs === undefined ? {} : { timeoutMs: place.timeoutMs }),
    ...(place.maxOutput === undefined ? {} : { maxOutput: place.maxOutput }),
  });
}

/** The migrations check, in a fresh checkout of the commit that is removed afterwards. */
async function migrations(
  rule: deploy.DeployRule,
  vars: DeployVars,
  place: StepPlace,
): Promise<deploys.DeployStep> {
  const argv = rule.migrations_check;
  if (argv === undefined) return skipped("migrations_check", "the rule has no migrations check");
  if (place.store === undefined)
    return failedStep(
      "migrations_check",
      `this machine has no clone of repository ${vars.repo} to check the commit in`,
    );
  try {
    // A commit that landed upstream after the clone's last fetch: take the base branch first.
    if (place.upstream !== undefined && !(await place.git.isCommit(place.store, vars.commit)))
      await place.git.base(place.store, place.upstream.url, place.upstream.base);
    const r = await withCheckout(
      place.git,
      place.store,
      vars.commit,
      (dir) => run(argv, vars, place, dir),
      place.checkoutRoot,
    );
    return stepOf("migrations_check", r);
  } catch (e) {
    return failedStep(
      "migrations_check",
      `no checkout of commit ${vars.commit} could be made: ${(e as Error).message}`,
    );
  }
}

/** Why a step failed, in a line. */
function why(name: string, step: deploys.DeployStep): string {
  const exit = /\[exit (\d+)\]\s*$/.exec(step.log);
  return `The ${name} failed${exit?.[1] === undefined ? "" : ` (exit ${exit[1]})`}.`;
}

/** The rollback after a failed step. */
async function rollBack(
  rule: deploy.DeployRule,
  vars: DeployVars,
  place: StepPlace,
  steps: deploys.DeployStep[],
  failed: string,
): Promise<Ended> {
  if (rule.rollback === undefined) {
    steps.push(skipped("rollback", "the rule has no rollback command"));
    return {
      outcome: "failed",
      steps,
      reason: `${failed} The rule has no rollback command: nothing was rolled back.`,
    };
  }
  const r = await run(rule.rollback, vars, place, place.cwd);
  const step = stepOf("rollback", r);
  steps.push(step);
  if (step.outcome === "ok")
    return { outcome: "rolled_back", steps, reason: `${failed} The rollback succeeded.` };
  return { outcome: "failed", steps, reason: `${failed} The rollback failed too.` };
}

/** Run the steps of `rule` for `vars`; never throws. */
export async function runSteps(
  rule: deploy.DeployRule,
  vars: DeployVars,
  place: StepPlace,
): Promise<Ended> {
  const steps: deploys.DeployStep[] = [];
  try {
    const check = await migrations(rule, vars, place);
    steps.push(check);
    if (check.outcome === "failed") {
      const failed = `${why("migrations check", check)} The deploy command did not run.`;
      return await rollBack(rule, vars, place, steps, failed);
    }
    const shipped = stepOf("deploy", await run(rule.deploy, vars, place, place.cwd));
    steps.push(shipped);
    if (shipped.outcome === "failed")
      return await rollBack(rule, vars, place, steps, why("deploy command", shipped));
    if (rule.healthcheck === undefined) {
      steps.push(skipped("liveness_check", "the rule has no liveness check"));
    } else {
      const alive = stepOf("liveness_check", await run(rule.healthcheck, vars, place, place.cwd));
      steps.push(alive);
      if (alive.outcome === "failed")
        return await rollBack(rule, vars, place, steps, why("liveness check", alive));
    }
    return { outcome: "deployed", steps, reason: "" };
  } catch (e) {
    return {
      outcome: "failed",
      steps,
      reason: `The deploy stopped on an error of the worker: ${(e as Error).message}`,
    };
  }
}
