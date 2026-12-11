/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The main check of a project (the setting `main_check`; no Rust counterpart):
// the full check that the stand runs by itself on the head of the base
// branch, for a project that has no GitHub CI (or has it, by the setting).
// Its result is written into the CI state of the base branch. The command is
// an argv array run without a shell. Nothing here names a command or a path.

import { z } from "zod";
import { Argv } from "./deploy.ts";

/** The limits of the check. */
export const MAIN_CHECK_LIMITS = {
  /** The least minutes between two runs (one minute to one week). */
  intervalMinutes: { min: 1, max: 10_080, default: 15 },
  /** The time limit of one run, in seconds (ten seconds to one day). */
  timeoutS: { min: 10, max: 86_400, default: 1_800 },
  /** The longest profile name, in characters. */
  profileMax: 200,
  /** The longest repository name, in characters. */
  repoMax: 200,
} as const;

/** The main check setting: what runs, how often at most, how long it may take. */
export const MainCheck = z.strictObject({
  /** The full-check command: a program and its arguments, no shell. */
  argv: Argv,
  /** The name of the `check` profile that holds the full test set (it must be trusted on the worker machine). */
  profile: z
    .string({ error: "the profile is a name" })
    .min(1, { error: "the profile name is empty" })
    .max(MAIN_CHECK_LIMITS.profileMax, {
      error: `at most ${MAIN_CHECK_LIMITS.profileMax} characters`,
    })
    .refine((s) => s.trim() !== "", { error: "the profile name is empty" }),
  /** The least minutes between two runs; a landing inside the interval is checked when it ends. */
  min_interval_minutes: z
    .number()
    .int()
    .min(MAIN_CHECK_LIMITS.intervalMinutes.min)
    .max(MAIN_CHECK_LIMITS.intervalMinutes.max)
    .default(MAIN_CHECK_LIMITS.intervalMinutes.default),
  /** The time limit of one run, in seconds. */
  timeout_s: z
    .number()
    .int()
    .min(MAIN_CHECK_LIMITS.timeoutS.min)
    .max(MAIN_CHECK_LIMITS.timeoutS.max)
    .default(MAIN_CHECK_LIMITS.timeoutS.default),
  /** Whether the check also runs for a repository that has GitHub CI (the last writer wins on the state). */
  also_with_github: z.boolean().default(false),
  /** The repository the check runs for; needed when the project binds several. */
  repo: z.string().min(1).max(MAIN_CHECK_LIMITS.repoMax).optional(),
});
export type MainCheck = z.infer<typeof MainCheck>;
