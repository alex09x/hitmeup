/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The deploy rule of a project (the setting `deploy_rule`): what the worker
// runs to deploy the project, when it does so, and how long it waits for a
// quiet moment. Every command is an argv array run without a shell; its first
// element is the program. Commands may use the placeholders `{commit}`,
// `{repo}` and `{project}`. Nothing here names a command, a path or an install.

import { z } from "zod";

/** The limits of the rule. */
export const DEPLOY_LIMITS = {
  argvMax: 64,
  argMax: 4_096,
  scheduleMinutes: { min: 1, max: 10_080 },
  quietThreshold: { min: 0, max: 64 },
  quietLimitS: { min: 0, max: 86_400, default: 600 },
} as const;

/** One command: a program and its arguments, no shell. */
export const Argv = z
  .array(
    z
      .string({ error: "each argument is a string" })
      .min(1, { error: "an argument is empty" })
      .max(DEPLOY_LIMITS.argMax, { error: `at most ${DEPLOY_LIMITS.argMax} characters` }),
  )
  .min(1, { error: "a command needs a program" })
  .max(DEPLOY_LIMITS.argvMax, { error: `at most ${DEPLOY_LIMITS.argvMax} elements` })
  .refine((a) => (a[0] ?? "").trim() !== "", { error: "the program name is empty" });
export type Argv = z.infer<typeof Argv>;

/** What starts a deploy. */
export const DEPLOY_TRIGGERS = ["landing", "group_release", "schedule"] as const;
export const DeployTrigger = z.enum(DEPLOY_TRIGGERS);
export type DeployTrigger = z.infer<typeof DeployTrigger>;

/** The deploy rule. */
export const DeployRule = z
  .strictObject({
    /** The deploy command. */
    deploy: Argv,
    /** What starts a deploy: a commit landing in main, a group's release, or a timer. */
    trigger: DeployTrigger,
    /** Minutes between deploys; required for `schedule`, refused for the others. */
    schedule_minutes: z
      .number()
      .int()
      .min(DEPLOY_LIMITS.scheduleMinutes.min)
      .max(DEPLOY_LIMITS.scheduleMinutes.max)
      .optional(),
    /** The repository the rule deploys; needed when the project binds several. */
    repo: z.string().min(1).max(200).optional(),
    /** Run in a fresh checkout of the commit before the deploy (none: skipped). */
    migrations_check: Argv.optional(),
    /** Run after the deploy to see the service is alive (none: skipped). */
    healthcheck: Argv.optional(),
    /** Run when a step fails (none: no rollback). */
    rollback: Argv.optional(),
    /** Active worker Runs that still allow the deploy. */
    quiet_threshold: z
      .number()
      .int()
      .min(DEPLOY_LIMITS.quietThreshold.min)
      .max(DEPLOY_LIMITS.quietThreshold.max)
      .default(0),
    /** The longest wait for quiet, in seconds; then the deploy goes ahead. */
    quiet_limit_s: z
      .number()
      .int()
      .min(DEPLOY_LIMITS.quietLimitS.min)
      .max(DEPLOY_LIMITS.quietLimitS.max)
      .default(DEPLOY_LIMITS.quietLimitS.default),
    /** How long before the limit the worker stops starting new Runs. */
    quiet_hold_last_s: z.number().int().min(0).default(0),
  })
  .superRefine((r, ctx) => {
    if (r.trigger === "schedule" && r.schedule_minutes === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["schedule_minutes"],
        message: "schedule_minutes is required for the schedule trigger",
      });
    }
    if (r.trigger !== "schedule" && r.schedule_minutes !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["schedule_minutes"],
        message: "schedule_minutes belongs to the schedule trigger only",
      });
    }
    if (r.quiet_hold_last_s > r.quiet_limit_s) {
      ctx.addIssue({
        code: "custom",
        path: ["quiet_hold_last_s"],
        message: "quiet_hold_last_s is larger than quiet_limit_s",
      });
    }
  });
export type DeployRule = z.infer<typeof DeployRule>;
