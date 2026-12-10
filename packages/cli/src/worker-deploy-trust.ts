/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The machine owner's approval of a project's deploy rule. A server-side rule
// cannot choose what runs on a machine: the owner approves the commands here
// (`hmu worker trust deploy PROJECT`), and only a digest of the argv set is
// kept, in the worker's policy file next to the digests of agent commands
// (`trust.deploy`: project → digest). A rule whose argv set changed has another
// digest and is not approved until it is approved again.

import { createHash } from "node:crypto";
import { canonicalJson, type deploy } from "@hitmeup/proto";
import type { Trust } from "./worker-policy.ts";

/** The commands a rule runs, in the order it runs them, each with the step it is. */
export function deployArgvs(rule: deploy.DeployRule): [string, string[]][] {
  const out: [string, string[]][] = [];
  if (rule.migrations_check !== undefined) out.push(["migrations check", rule.migrations_check]);
  out.push(["deploy", rule.deploy]);
  if (rule.healthcheck !== undefined) out.push(["liveness check", rule.healthcheck]);
  if (rule.rollback !== undefined) out.push(["rollback", rule.rollback]);
  return out;
}

/**
 * The digest of the argv set of `rule`: each command under the step it serves
 * (so a command moved to another step is another set), nothing else of the rule.
 */
export function deployDigest(rule: deploy.DeployRule): string {
  const set = {
    deploy: rule.deploy,
    healthcheck: rule.healthcheck ?? null,
    migrations_check: rule.migrations_check ?? null,
    rollback: rule.rollback ?? null,
  };
  return createHash("sha256").update(canonicalJson(set)).digest("hex");
}

/** The key of a project in the policy: project names do not differ by case. */
const keyOf = (project: string) => project.toLowerCase();

/** Allow the argv set of `rule` of `project`, and only it; the recorded digest. */
export function approveDeploy(t: Trust, project: string, rule: deploy.DeployRule): string {
  const digest = deployDigest(rule);
  t.deploy[keyOf(project)] = digest;
  return digest;
}

/** Withdraw the approval of the deploy rule of `project`. */
export function forgetDeploy(t: Trust, project: string): void {
  delete t.deploy[keyOf(project)];
}

/** Whether `rule` of `project` may run here: its argv set now is the one the owner allowed. */
export const approvedDeploy = (t: Trust, project: string, rule: deploy.DeployRule) =>
  t.deploy[keyOf(project)] === deployDigest(rule);

/** What the owner is shown before approving: every command, one argument per line. */
export function showDeploy(project: string, rule: deploy.DeployRule): string {
  const lines = [
    `Deploy rule of project ${project} (trigger: ${rule.trigger}). Commands, run without a shell:`,
  ];
  for (const [step, argv] of deployArgvs(rule)) {
    lines.push(`  ${step}:`);
    for (const [i, a] of argv.entries())
      lines.push(`    ${i === 0 ? "program" : `arg ${i}`}: ${JSON.stringify(a)}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Why `rule` of `project` may not run here; undefined when it may. */
export function notApproved(
  t: Trust,
  project: string,
  rule: deploy.DeployRule,
): string | undefined {
  if (approvedDeploy(t, project, rule)) return undefined;
  const hint = `Approve it on this machine with: hmu worker trust deploy ${project}`;
  return t.deploy[keyOf(project)] === undefined
    ? `The deploy rule of ${project} is not approved on this machine. ${hint}`
    : `The deploy rule of ${project} changed since it was approved on this machine. ${hint}`;
}

/** What a gated run came to: it ran and gave `value`, or it was not approved and nothing ran. */
export type Gated<T> = { ran: true; value: T } | { ran: false; reason: string };

/** Run `run` only when the argv set of `rule` is the one approved for `project` here. */
export async function whenApproved<T>(
  t: Trust,
  project: string,
  rule: deploy.DeployRule,
  run: () => Promise<T>,
): Promise<Gated<T>> {
  const reason = notApproved(t, project, rule);
  if (reason !== undefined) return { ran: false, reason };
  return { ran: true, value: await run() };
}
