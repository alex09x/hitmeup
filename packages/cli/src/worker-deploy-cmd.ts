/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker trust deploy PROJECT [--yes]`: the machine owner approves the
// commands of the project's deploy rule on this machine. The rule is read from
// the project's settings as the person signed in; each argv is shown, and
// after `yes` only the digest of the argv set goes into the worker's policy
// file (never an argument, a placeholder value or any other part of the rule).

import { segment } from "@hitmeup/client";
import { deploy } from "@hitmeup/proto";
import type { Env } from "./env.ts";
import { api } from "./failure.ts";
import { session } from "./io.ts";
import { wrap } from "./worker-cmd.ts";
import { approveDeploy, approvedDeploy, deployDigest, showDeploy } from "./worker-deploy-trust.ts";
import { checkName, loadPolicy, updatePolicy } from "./worker-policy.ts";

/** The deploy rule of `project` as the server holds it; undefined when the project has none. */
export async function ruleOf(env: Env, project: string): Promise<deploy.DeployRule | undefined> {
  const { client } = session(env);
  const read = (await client
    .call("GET", `/v1/projects/${segment(project)}/settings`)
    .catch((e) => Promise.reject(api(e)))) as { items?: { key?: unknown; value?: unknown }[] };
  const row = read.items?.find((r) => r.key === "deploy_rule");
  if (row === undefined || row.value === null || row.value === undefined) return undefined;
  return deploy.DeployRule.parse(row.value);
}

export const workerTrustDeploy = (env: Env, project: string, yes: boolean) =>
  wrap(async () => {
    checkName(project);
    const rule = await ruleOf(env, project);
    if (rule === undefined)
      throw new Error(`Project ${project} has no deploy rule: there is nothing to approve.`);
    env.out(showDeploy(project, rule));
    if (approvedDeploy(loadPolicy(env.configDir).trust, project, rule)) {
      env.out("These commands are already approved on this machine.\n");
      return;
    }
    if (
      !yes &&
      env.prompt("Approve these commands on this machine? Type yes: ")?.trim() !== "yes"
    ) {
      throw new Error("Not approved: nothing was written (answer `yes`, or pass --yes).");
    }
    await updatePolicy(env.configDir, (p) => {
      approveDeploy(p.trust, project, rule);
    });
    env.out(
      `Approved the deploy commands of ${project} with digest ${deployDigest(rule)} on this machine.\n`,
    );
  });
