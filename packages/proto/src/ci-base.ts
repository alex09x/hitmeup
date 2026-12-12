/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The CI state of a repository's base branch (no Rust counterpart): what the
// worker's CI watcher reports of the head of the branch, and the state the
// server keeps and shows on the project board.

import { z } from "zod";

/** The most characters of the log excerpt of the failed jobs a report may carry. */
export const CI_EXCERPT_MAX = 12_000;

/** The most characters of the log of a stand run that the state keeps (the server cuts a longer one). */
export const CI_LOG_MAX = 100_000;

/** Who wrote the state: GitHub's CI (the worker's watcher) or the stand's own main check. */
export const CI_SOURCES = ["github", "stand"] as const;
export const CiSource = z.enum(CI_SOURCES, { error: "The source is github or stand." });
export type CiSource = z.infer<typeof CiSource>;

const sha = z
  .string()
  .regex(/^[0-9A-Za-z]{4,64}$/, { error: "A commit is its hash." })
  .transform((s) => s.toLowerCase());

const shaOrNull = sha.nullish().transform((v) => v ?? null);

/**
 * What the watcher saw at the head of the base branch: green, red with the
 * failed run, or rerun (the failed jobs of the head are being rerun once and
 * the result is not known yet). A red report must carry the run page and a log
 * excerpt of the failed jobs: the urgent Request and the board show both. A
 * rerun report needs only the branch and the head: the server holds the Queue
 * of that base until the next green or red report, or until the hold lapses.
 */
export const CiBaseReport = z
  .strictObject({
    branch: z.string().min(1).max(255),
    state: z.enum(["green", "red", "rerun"], { error: "The state is green, red or rerun." }),
    /** The commit at the head of the branch that the state is of. */
    head_sha: sha,
    /** The page of the failed run (required when red; a green report may leave it out). */
    run_url: z
      .string()
      .max(2048)
      .nullish()
      .transform((v) => v ?? null),
    /** The log of the failed jobs (required when red), cut to `CI_EXCERPT_MAX` characters by the server when longer. */
    excerpt: z
      .string()
      .nullish()
      .transform((v) => v ?? null),
    /** The oldest commit of this red run the watcher knows of; the head when not given. */
    first_red_sha: shaOrNull,
    /** The last commit the watcher saw green before the red; used when the server has not seen one. */
    last_green_sha: shaOrNull,
    /** Who ran the check (github when left out). */
    source: CiSource.optional(),
    /** The whole log of the run (a stand run's; the server cuts it to `CI_LOG_MAX` characters). */
    log: z
      .string()
      .nullish()
      .transform((v) => v ?? null),
    /** Red: the failed jobs were rerun once and failed again (false when left out). */
    rerun: z.boolean().default(false),
    /** Red: the same commit passed in a pull_request run (false when left out). */
    pr_passed: z.boolean().default(false),
  })
  .superRefine((r, ctx) => {
    if (r.state !== "red") return;
    if (r.run_url === null || r.run_url.trim() === "")
      ctx.addIssue({
        code: "custom",
        path: ["run_url"],
        message: "A red report carries the page of the failed run.",
      });
    if (r.excerpt === null || r.excerpt.trim() === "")
      ctx.addIssue({
        code: "custom",
        path: ["excerpt"],
        message: "A red report carries the log excerpt of the failed jobs.",
      });
  });
export type CiBaseReport = z.infer<typeof CiBaseReport>;

/**
 * The base branch CI state as the board shows it: green, or red since a commit
 * with the failed run; and the head whose failed jobs are being rerun, if any.
 */
export interface CiBaseView {
  repo: string;
  branch: string;
  state: "green" | "red";
  head_sha: string;
  /** Red: the commit where the red period began. */
  first_red_sha: string | null;
  /** The last commit seen green (while red: the one before the red). */
  last_green_sha: string | null;
  /** Red: the page of the failed run. */
  run_url: string | null;
  /** Who ran the check: GitHub's CI or the stand's main check. */
  source: CiSource;
  /** Whether the state keeps the log of the run (served by a project route). */
  has_log: boolean;
  /** The route that serves the log of the run (a path), when the state keeps one. */
  log_url: string | null;
  /**
   * The kept red period (the current one, or the last one after green): the failed jobs of its
   * head `rerun_sha` were rerun once and failed again.
   */
  rerun: boolean;
  /** The red head the rerun fact was reported for, or null. */
  rerun_sha: string | null;
  /** The kept red period: its head `pr_passed_sha` passed in its pull_request run. */
  pr_passed: boolean;
  /** The red head the pull_request fact was reported for, or null. */
  pr_passed_sha: string | null;
  /** The head commit whose failed jobs are being rerun while the Queue holds, or null. */
  rerunning: string | null;
  /** Red: the Request "fix main" opened for the period (its code), when there is one. */
  request: string | null;
  /** When the state last changed. */
  changed_at: string;
}
