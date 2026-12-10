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
// pending while a run is still going, green otherwise. The head is the
// branch's head commit (not the commit of the newest run), and the commits
// are taken in the branch's ancestry order; walking back from a red head finds the first red commit and
// the last green one.

import type { WorkflowRun } from "./github-actions.ts";

/** Conclusions that make a run, and so its commit, red. */
const RED = new Set(["failure", "timed_out", "startup_failure"]);

/** Events whose runs are not of the branch itself. */
const NOT_BRANCH = new Set(["pull_request", "pull_request_target"]);

export type CommitState = "red" | "pending" | "green";

export interface Commit {
  sha: string;
  state: CommitState;
  /** The newest failed run of the commit, when it is red. */
  failed?: WorkflowRun;
}

export type Verdict =
  | { state: "green"; head: string }
  | {
      state: "red";
      head: string;
      firstRed: string;
      lastGreen: string | null;
      failed: WorkflowRun;
    };

/**
 * The commits of `runs` (newest first), each with its state. Per workflow, the newest COMPLETED run
 * decides: a failed one makes the commit red even while a newer run (a rerun) is still going; with
 * no red workflow, the commit is pending while a workflow has a run not completed.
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
    else if (w.done === undefined) w.done = r;
  }
  return order.map((sha): Commit => {
    const mine = [...(by.get(sha)?.values() ?? [])];
    const failed = mine.find((w) => w.done !== undefined && RED.has(w.done.conclusion ?? ""))?.done;
    if (failed !== undefined) return { sha, state: "red", failed };
    if (mine.some((w) => w.open || w.done === undefined)) return { sha, state: "pending" };
    return { sha, state: "green" };
  });
}

/**
 * Green or red for the head commit; undefined when the head has no run yet or is still running.
 * `order` is the branch's commits, newest first, in ancestry order (the head is `order[0]`): the
 * order of the runs says nothing of it. Commits without runs, or not in `order`, are skipped.
 */
export function verdictOf(runs: WorkflowRun[], order: string[]): Verdict | undefined {
  const known = new Map(commitsOf(runs).map((c) => [c.sha, c]));
  const commits = order.flatMap((sha) => known.get(sha) ?? []);
  const head = commits[0];
  if (head === undefined || head.sha !== order[0] || head.state === "pending") return undefined;
  if (head.state === "green") return { state: "green", head: head.sha };
  let firstRed = head.sha;
  let lastGreen: string | null = null;
  for (const c of commits.slice(1)) {
    if (c.state === "green") {
      lastGreen = c.sha;
      break;
    }
    // A commit still running is unknown: the walk goes past it.
    if (c.state === "red") firstRed = c.sha;
  }
  return { state: "red", head: head.sha, firstRed, lastGreen, failed: head.failed as WorkflowRun };
}
