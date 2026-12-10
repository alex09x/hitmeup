/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a worker reports of a deploy it ran (no Rust counterpart): the steps
// with their outcome and output, the final outcome, and the bounded texts the
// journal row and the "Fix the deploy" Request are made of. A text that is
// longer than its bound is cut from the front, so the end of the output (where
// a failure shows) is kept, and the cut says how much was left out.

import { StoreError } from "../error.ts";

/** The steps of a deploy, in the order they run (the rollback only after a failure). */
export const DEPLOY_STEPS = ["migrations_check", "deploy", "liveness_check", "rollback"] as const;
export type DeployStepName = (typeof DEPLOY_STEPS)[number];

/** How a step ended; `skipped` is a step the rule has no command for. */
export const STEP_OUTCOMES = ["ok", "failed", "skipped"] as const;
export type StepOutcome = (typeof STEP_OUTCOMES)[number];

/** What the final outcome of a reported deploy can be. */
export const REPORT_OUTCOMES = ["deployed", "failed", "rolled_back"] as const;
export type ReportOutcome = (typeof REPORT_OUTCOMES)[number];

/** One step the worker ran. */
export interface DeployStep {
  step: DeployStepName;
  outcome: StepOutcome;
  /** Its output (cut to DEPLOY_STEP_LOG_MAX characters). */
  log: string;
}

/** The worker's report of a deploy it held. */
export interface DeployReport {
  outcome: ReportOutcome;
  steps: DeployStep[];
  /** Why it failed or was rolled back; the failed step when not given. */
  reason?: string | null;
}

/** The longest output kept of one step, in characters. */
export const DEPLOY_STEP_LOG_MAX = 4_000;
/** The longest journal log, in characters (the table allows 20000; a Request text allows 16000). */
export const DEPLOY_LOG_MAX = 12_000;
/** The longest reason, in characters. */
export const DEPLOY_REASON_MAX = 1_000;
/** The most steps one report holds. */
export const DEPLOY_STEPS_MAX = 16;
/** The title of the Request a failed deploy opens. */
export const FIX_TITLE = "Fix the deploy";

/** Room kept for the cut note, so the result is never longer than the bound. */
const NOTE_ROOM = 80;

/** `s` as it is when it fits `max` characters, else its last characters behind a note of what was cut. */
export function cutLog(s: string, max: number): string {
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  const keep = Math.max(max - NOTE_ROOM, 0);
  const cut = chars.length - keep;
  const note = `[log cut: the first ${cut} of ${chars.length} characters are left out]\n`;
  return note + chars.slice(cut).join("");
}

const invalid = (message: string) => new StoreError({ kind: "invalid", message });

/** Refuse a report that is not shaped like one. */
export function checkReport(rep: DeployReport): void {
  if (!REPORT_OUTCOMES.includes(rep.outcome))
    throw invalid(`unknown deploy outcome ${rep.outcome}`);
  if (rep.steps.length > DEPLOY_STEPS_MAX)
    throw invalid(`a deploy report holds at most ${DEPLOY_STEPS_MAX} steps`);
  for (const s of rep.steps) {
    if (!DEPLOY_STEPS.includes(s.step)) throw invalid(`unknown deploy step ${s.step}`);
    if (!STEP_OUTCOMES.includes(s.outcome)) throw invalid(`unknown step outcome ${s.outcome}`);
  }
}

/** The journal log of `steps`: each step's outcome and output, bounded step by step and as a whole. */
export function composeLog(steps: DeployStep[]): string {
  const text = steps
    .map((s) => `== ${s.step}: ${s.outcome}\n${cutLog(s.log, DEPLOY_STEP_LOG_MAX).trimEnd()}`)
    .join("\n");
  return cutLog(text, DEPLOY_LOG_MAX);
}

/** Why the deploy did not end well: the reason given, else the first failed step. */
export function composeReason(rep: DeployReport): string | null {
  if (rep.outcome === "deployed") return null;
  const given = (rep.reason ?? "").trim();
  if (given !== "") return cutLog(given, DEPLOY_REASON_MAX);
  const failed = rep.steps.find((s) => s.outcome === "failed" && s.step !== "rollback");
  const what = failed === undefined ? "a step" : `the step ${failed.step}`;
  return `The deploy ${rep.outcome === "failed" ? "failed" : "was rolled back"}: ${what} failed.`;
}

/** What the "Fix the deploy" Request says: the commit, what happened and the bounded log. */
export function fixText(
  d: { repo: string; commit_sha: string; trigger_kind: string },
  outcome: ReportOutcome,
  reason: string | null,
  log: string,
): string {
  const ended = outcome === "rolled_back" ? "was rolled back" : "failed";
  return [
    `The deploy of commit ${d.commit_sha} of repository ${d.repo} ${ended} (trigger: ${d.trigger_kind}).`,
    ...(reason === null ? [] : [`Reason: ${reason}`]),
    "Log:",
    log === "" ? "(no output)" : log,
  ].join("\n\n");
}
