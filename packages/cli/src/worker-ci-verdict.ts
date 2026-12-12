/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the runs of a base branch say (no Rust counterpart): the runs are
// grouped by commit; a commit is red when a completed run of it failed,
// pending while a run is still going, green when its runs all passed, and
// without a verdict ("none") when it has no run that says anything: a
// cancelled or skipped run says nothing, so it is never green and never red.
// The head is the branch's head commit (not the commit of the newest run),
// and the commits are taken in the branch's ancestry order; walking back from
// a red commit finds the first red commit and the last green one, going past
// the commits that are running or have no verdict.

import type { WorkflowRun } from "./github-actions.ts";

/** Conclusions that make a run, and so its commit, red. */
const RED = new Set(["failure", "timed_out", "startup_failure"]);

/** Conclusions of a run that gives no verdict for its commit: neither green nor red. */
const SILENT = new Set(["cancelled", "skipped"]);

/** Events whose runs are not of the branch itself. */
const NOT_BRANCH = new Set(["pull_request", "pull_request_target"]);

export type CommitState = "red" | "pending" | "green" | "none";

export interface Commit {
  sha: string;
  state: CommitState;
  /** The newest failed run of the commit, when it is red. */
  failed?: WorkflowRun;
}

export type Red = {
  state: "red";
  /** The commit the report is for: the branch head. */
  head: string;
  /** The red commit whose failed run is shown: the head, or the newest settled commit below it. */
  commit: string;
  firstRed: string;
  lastGreen: string | null;
  failed: WorkflowRun;
};

/** Green: `head` is the commit that is green (the branch head, or an older commit that passed). */
export type Verdict = { state: "green"; head: string } | Red;

/**
 * The commits of `runs` (newest first), each with its state. Per workflow, the newest COMPLETED run
 * that gives a verdict decides (a cancelled or skipped run is left out): a failed one makes the
 * commit red even while a newer run (a rerun) is still going; with no red workflow, the commit is
 * pending while a workflow has a run not completed, and without a verdict when no workflow has a
 * run that gives one.
 */
export function commitsOf(runs: WorkflowRun[]): Commit[] {
  const order: string[] = [];
  const by = new Map<string, Map<number | string, { done?: WorkflowRun; open: boolean }>>();
  for (const r of runs) {
    if (NOT_BRANCH.has(r.event)) continue;
    let mine = by.get(r.headSha);
    if (mine === undefined) {
      mine = new Map();
      by.set(r.headSha, mine);
      order.push(r.headSha);
    }
    // Newest first. Workflows are told apart by id, not by name: two of them may share a name.
    const key = r.workflowId > 0 ? r.workflowId : `name:${r.name}`;
    let w = mine.get(key);
    if (w === undefined) {
      w = { open: false };
      mine.set(key, w);
    }
    if (r.status !== "completed") w.open = true;
    else if (w.done === undefined && !SILENT.has(r.conclusion ?? "")) w.done = r;
  }
  return order.map((sha): Commit => {
    // A workflow with no open run and no run that gives a verdict says nothing.
    const mine = [...(by.get(sha)?.values() ?? [])].filter((w) => w.open || w.done !== undefined);
    const failed = mine.find((w) => w.done !== undefined && RED.has(w.done.conclusion ?? ""))?.done;
    if (failed !== undefined) return { sha, state: "red", failed };
    if (mine.some((w) => w.open)) return { sha, state: "pending" };
    return { sha, state: mine.length === 0 ? "none" : "green" };
  });
}

/** The commits of `order` that have runs, in the branch's order (commits without runs are skipped). */
function known(runs: WorkflowRun[], order: string[]): Commit[] {
  const by = new Map(commitsOf(runs).map((c) => [c.sha, c]));
  return order.flatMap((sha) => by.get(sha) ?? []);
}

/** The state of commit `sha`; undefined when it has no run. */
export const stateOf = (
  runs: WorkflowRun[],
  order: string[],
  sha: string,
): CommitState | undefined => known(runs, order).find((c) => c.sha === sha)?.state;

/** The commits below the head that have runs, newest first (the head itself is left out). */
export const belowHead = (runs: WorkflowRun[], order: string[]): Commit[] =>
  known(runs, order).filter((c) => c.sha !== order[0]);

/**
 * Green or red for commit `at` of `order`, reported for the head (`order[0]`); undefined when `at`
 * has no run, is still running or has no verdict. A red commit is walked back to its first red
 * commit and the last green one before it.
 */
export function commitVerdict(
  runs: WorkflowRun[],
  order: string[],
  at: string,
): Verdict | undefined {
  const commits = known(runs, order);
  const i = commits.findIndex((c) => c.sha === at);
  const c = commits[i];
  const head = order[0];
  if (c === undefined || head === undefined) return undefined;
  if (c.state === "green") return { state: "green", head: c.sha };
  if (c.state !== "red") return undefined;
  let firstRed = c.sha;
  let lastGreen: string | null = null;
  for (const o of commits.slice(i + 1)) {
    if (o.state === "green") {
      lastGreen = o.sha;
      break;
    }
    // A commit still running, or without a verdict, is unknown: the walk goes past it.
    if (o.state === "red") firstRed = o.sha;
  }
  return {
    state: "red",
    head,
    commit: c.sha,
    firstRed,
    lastGreen,
    failed: c.failed as WorkflowRun,
  };
}

/**
 * Green or red for the head commit; undefined when the head has no run yet, is still running or has
 * no verdict. `order` is the branch's commits, newest first, in ancestry order (the head is
 * `order[0]`): the order of the runs says nothing of it.
 */
export function verdictOf(runs: WorkflowRun[], order: string[]): Verdict | undefined {
  const head = order[0];
  return head === undefined ? undefined : commitVerdict(runs, order, head);
}
