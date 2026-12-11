/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The deploy routes (no Rust counterpart): what a worker calls to list, claim
// and report the deploys of the projects it serves, and the journal any member
// of a project reads. Replies are checked by the zod shapes below.

import { deploy } from "@hitmeup/proto";
import { z } from "zod";
import type { Client } from "./client.ts";
import { segment } from "./types.ts";

export const DEPLOY_STATES = [
  "waiting",
  "running",
  "deployed",
  "refused",
  "failed",
  "rolled_back",
] as const;
export const DEPLOY_STEPS = ["migrations_check", "deploy", "liveness_check", "rollback"] as const;
export const STEP_OUTCOMES = ["ok", "failed", "skipped"] as const;
export const REPORT_OUTCOMES = ["deployed", "failed", "rolled_back"] as const;

/** One row of the deploy journal. */
export const Deploy = z.object({
  id: z.string(),
  repo: z.string(),
  commit_sha: z.string(),
  trigger_kind: deploy.DeployTrigger,
  state: z.enum(DEPLOY_STATES),
  reason: z.string().nullable(),
  log: z.string(),
  created_at: z.number(),
  started_at: z.number().nullable(),
  finished_at: z.number().nullable(),
  claimed_by: z.string().nullable(),
  fix_request_id: z.string().nullable(),
});
export type Deploy = z.infer<typeof Deploy>;

/** The journal of a project, newest first. */
export const Journal = z.object({ items: z.array(Deploy) });
export type Journal = z.infer<typeof Journal>;

/** How long the worker waits for a quiet moment. */
export const Quiet = z.object({
  threshold: z.number(),
  limit_s: z.number(),
  hold_last_s: z.number(),
});
export type Quiet = z.infer<typeof Quiet>;

/** A deploy waiting for the worker, with the rule it runs by. */
export const DeployJob = Deploy.extend({
  project: z.string(),
  project_id: z.string(),
  rule: deploy.DeployRule,
  quiet: Quiet,
});
export type DeployJob = z.infer<typeof DeployJob>;

export const DeployJobs = z.object({ items: z.array(DeployJob) });

/** What a claim answered: the deploy is the worker's (with its rule), or it was refused with the reason. */
export const DeployClaim = z.object({
  applied: z.boolean(),
  refused: z.boolean(),
  reason: z.string().nullable(),
  deploy: Deploy,
  rule: deploy.DeployRule.optional(),
  quiet: Quiet.optional(),
});
export type DeployClaim = z.infer<typeof DeployClaim>;

/** One step the worker ran. */
export interface DeployStep {
  step: (typeof DEPLOY_STEPS)[number];
  outcome: (typeof STEP_OUTCOMES)[number];
  log: string;
}

/** The worker's report of a deploy it held. */
export interface DeployReportBody {
  outcome: (typeof REPORT_OUTCOMES)[number];
  steps: DeployStep[];
  reason?: string | null;
}

/** What a report answered; `request` is the "Fix the deploy" Request of a failure. */
export const DeployReportAnswer = z.object({
  applied: z.boolean(),
  deploy: Deploy,
  request: z.object({ id: z.string(), code: z.string(), state: z.string() }).nullable(),
});
export type DeployReportAnswer = z.infer<typeof DeployReportAnswer>;

const undef = (what: string): never => {
  throw new Error(`empty reply to ${what}`);
};

/** `GET /v1/worker/deploy-jobs`: the deploys waiting for this machine. */
export async function deployJobs(c: Client): Promise<DeployJob[]> {
  const r = await c.call("GET", "/v1/worker/deploy-jobs", { schema: DeployJobs });
  return (r ?? undef("GET /v1/worker/deploy-jobs")).items;
}

const jobPath = (project: string, id: string) =>
  `/v1/worker/projects/${segment(project)}/deploys/${segment(id)}`;

/** `POST /v1/worker/projects/{p}/deploys/{id}/claim`. */
export async function claimDeploy(c: Client, project: string, id: string): Promise<DeployClaim> {
  const path = `${jobPath(project, id)}/claim`;
  return (await c.call("POST", path, { body: {}, schema: DeployClaim })) ?? undef(path);
}

/** `POST /v1/worker/projects/{p}/deploys/{id}/report`. */
export async function reportDeploy(
  c: Client,
  project: string,
  id: string,
  body: DeployReportBody,
): Promise<DeployReportAnswer> {
  const path = `${jobPath(project, id)}/report`;
  return (await c.call("POST", path, { body, schema: DeployReportAnswer })) ?? undef(path);
}

/** `GET /v1/projects/{p}/deploys`: the journal, newest first (`limit` up to 200). */
export async function deployJournal(c: Client, project: string, limit?: number): Promise<Deploy[]> {
  const q = limit === undefined ? "" : `?limit=${Math.trunc(limit)}`;
  const path = `/v1/projects/${segment(project)}/deploys${q}`;
  return ((await c.call("GET", path, { schema: Journal })) ?? undef(path)).items;
}
