/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the CI watcher reports of a base branch head (no Rust counterpart). A
// red head is not reported red at once: the failed jobs of its push runs are
// rerun once (queue-rerun.ts, with the record kept in the worker's state
// folder, the same file the Queue's PR rerun of that commit uses), and while
// the rerun runs the server is told "rerun", which holds the Queue of that
// base. Settled green: green is reported, then the tests that failed first go
// to `ci/flaky`, a batch at a time (worker-ci-flaky.ts). Settled red: red with
// the rerun mark. Both say whether the same commit passed in its pull_request run.
// A head that has no verdict (still running, no run yet, only cancelled runs)
// is decided by the newest settled commit below it: green says nothing; red
// has its failed jobs rerun once (the record is that commit's), the rerun report
// is sent for the head, and red after the rerun is reported for the head; a
// rerun that passes while the head still runs is reported green for that
// commit, which ends the hold and any red period.

import { CI_EXCERPT_MAX } from "@hitmeup/proto";
import type { GithubActions, WorkflowRun } from "./github-actions.ts";
import {
  keepRerun,
  type RerunRecord,
  type RerunScope,
  readRerun,
  recoverRerun,
  rerunProgress,
  startRerun,
} from "./queue-rerun.ts";
import {
  type BaseIo,
  flaky,
  flakyLeft,
  PR_EVENTS,
  post,
  prPassed,
  SAME_PR,
  said,
  whereOf,
} from "./worker-ci-flaky.ts";
import { belowHead, commitVerdict, type Red, stateOf, verdictOf } from "./worker-ci-verdict.ts";

/** While a rerun runs, the head is looked at again this soon (ms), which refreshes the hold. */
export const RERUN_LOOK_MS = 60_000;

/**
 * What one look did: how many reports reached the server, and whether the head
 * must be looked at again soon (a rerun runs: the look is not a full interval).
 * Undefined: nothing was said (no run yet, or the head is still running).
 */
export type BaseLook = { sent: number; soon: boolean } | undefined;

/** The runs a base rerun looks at: the base branch's own, not the pull_request ones. */
const scope = (io: BaseIo, mark?: RerunScope["mark"]): RerunScope => ({
  skip: PR_EVENTS,
  branch: io.branch,
  ...(mark !== undefined ? { mark } : {}),
});

/** The ends of the failed jobs' logs of a run as one text, within the report's limit. */
export async function excerptOf(a: GithubActions, run: { id: number; name: string; url: string }) {
  // A GitHub error here is not hidden: the report fails and is retried at the next tick.
  const failed = await a.failedJobLogs(run.id, Math.floor(CI_EXCERPT_MAX / 3));
  let text = failed
    .map((j) => `== ${j.name} (${j.conclusion ?? j.status}) ==\n${j.excerpt || "(empty log)"}`)
    .join("\n\n");
  if (text.trim() === "") text = `Run "${run.name}" failed: ${run.url}`;
  return text.slice(-CI_EXCERPT_MAX);
}

/**
 * Read the base branch runs and report its head; see `BaseLook`. The flaky
 * reports an earlier head still owes are sent too; when they fail, the head is
 * looked at again soon.
 */
export async function lookAtBase(
  io: BaseIo,
  runs: WorkflowRun[],
  order: string[],
): Promise<BaseLook> {
  const v = verdictOf(runs, order);
  let look: BaseLook;
  if (v === undefined) {
    // The head has no verdict: its own rerun still holds; else the newest settled commit below decides.
    look =
      (await pending(io, order[0], stateOf(runs, order, order[0] ?? "") === "none")) ??
      (await older(io, runs, order));
  } else if (v.state === "green") look = await green(io, v.head);
  else look = await red(io, v, order);
  const left = await flakyLeft(io, order[0]);
  if (left.sent === 0 && !left.failed) return look;
  return { sent: (look?.sent ?? 0) + left.sent, soon: left.failed || (look?.soon ?? false) };
}

/** The "rerun" report: the server holds (or keeps holding) the Queue of this base. */
async function hold(io: BaseIo, head: string): Promise<BaseLook> {
  await post(io, "base", { branch: io.branch, state: "rerun", head_sha: head });
  return { sent: 1, soon: true };
}

/**
 * The head is still running. While the rerun of its failed jobs runs, GitHub
 * shows its runs in progress: the hold is refreshed. A record lost on this
 * machine is rebuilt from GitHub's attempt, never by a second rerun. A head
 * without a verdict (`none`: its rerun was cancelled) is not held for once the
 * rerun is over.
 */
async function pending(io: BaseIo, head: string | undefined, none = false): Promise<BaseLook> {
  if (head === undefined) return undefined;
  const rec = await recoverRerun(
    io.a,
    io.dir,
    head,
    scope(io, { base: "rerun", repo: whereOf(io) }),
  );
  if (rec?.base !== "rerun") return undefined;
  // Runs whose rerun was not asked yet (a stop in between) are asked now.
  const progress = await rerunProgress(io.a, io.dir, rec);
  if (none && progress === "settled") return undefined;
  return hold(io, head);
}

/**
 * The head has no verdict (running, no run yet, or only cancelled runs): the newest settled
 * commit below it decides. A commit below that is running under its own rerun keeps the hold.
 * Green: nothing is said, except for a commit whose rerun passed: it is reported green (which ends
 * the hold and any red period) with its flaky tests. Red: the commit's failed jobs are rerun once
 * and the rerun is reported for the head; red after it is reported for the head, with the rerun mark.
 */
async function older(io: BaseIo, runs: WorkflowRun[], order: string[]): Promise<BaseLook> {
  const head = order[0];
  if (head === undefined) return undefined;
  for (const c of belowHead(runs, order)) {
    if (c.state === "none") continue;
    const rec = readRerun(io.dir, c.sha);
    if (c.state === "pending") {
      // A running commit is unknown, unless its own rerun runs: then the hold stands.
      if (rec?.base !== "rerun") continue;
      await rerunProgress(io.a, io.dir, rec);
      return hold(io, head);
    }
    if (c.state === "red") return red(io, commitVerdict(runs, order, c.sha) as Red, order);
    const sendsFlaky = rec?.base === "green" && rec.sent < rec.tests.length;
    return rec?.base === "rerun" || sendsFlaky ? green(io, c.sha) : undefined;
  }
  return undefined;
}

/** Red as reported before the rerun was known: the failed run, the commits and the log excerpt. */
async function redBody(io: BaseIo, v: Red) {
  return {
    branch: io.branch,
    state: "red",
    head_sha: v.head,
    first_red_sha: v.firstRed,
    last_green_sha: v.lastGreen,
    run_url: v.failed.url,
    excerpt: await excerptOf(io.a, v.failed),
  };
}

function mark(io: BaseIo, rec: RerunRecord, base: NonNullable<RerunRecord["base"]>) {
  rec.base = base;
  rec.repo = whereOf(io);
  keepRerun(io.dir, rec);
}

/**
 * A red commit: `v.commit` is the head, or the newest settled commit below a head that has no verdict
 * yet. The rerun and its record are of `v.commit`; every report is for `v.head`, the head of the base.
 */
async function red(io: BaseIo, v: Red, order: string[]): Promise<BaseLook> {
  const { head, commit } = v;
  const rec = await recoverRerun(io.a, io.dir, commit, scope(io));
  if (rec === undefined) {
    // The mark is kept before GitHub is asked: a stop right after still holds.
    const started = await startRerun(
      io.a,
      io.dir,
      commit,
      scope(io, { base: "rerun", repo: whereOf(io) }),
    );
    // No failed workflow run that can be rerun: red at once, as before.
    if (started === undefined) {
      await post(io, "base", await redBody(io, v));
      return { sent: 1, soon: false };
    }
    tell(io, v, "red, failed jobs rerun once");
    return hold(io, head);
  }
  let now = v;
  if (rec.base !== "red" && rec.base !== "green") {
    if ((await rerunProgress(io.a, io.dir, rec)) !== "settled") {
      if (rec.base !== "rerun") {
        mark(io, rec, "rerun");
        tell(io, v, "red, failed jobs rerun once");
      }
      return hold(io, head);
    }
    // Settled: the branch runs read before may predate the rerun's end, so they are read again.
    const runs = await io.a.branchRuns(io.branch);
    if (commit !== head) {
      const headVerdict = verdictOf(runs, order);
      if (headVerdict?.state === "green") return green(io, head);
      if (headVerdict?.state === "red") return red(io, headVerdict, order);
    }
    const again = commitVerdict(runs, order, commit);
    if (again === undefined) {
      // A rerun that was cancelled leaves the commit without a verdict: it holds nothing.
      if (stateOf(runs, order, commit) === "none") return older(io, runs, order);
      return rec.base === "rerun" ? hold(io, head) : { sent: 0, soon: true };
    }
    if (again.state === "green") return green(io, commit);
    now = again;
  }
  // Red after the one rerun (or red again later): never a second rerun.
  const pr = await prPassed(io.a, commit);
  await post(io, "base", {
    ...(await redBody(io, now)),
    rerun: true,
    ...(pr ? { pr_passed: true } : {}),
  });
  if (rec.base !== "red") {
    mark(io, rec, "red");
    tell(io, v, `red again after the rerun of the failed jobs${pr ? `; ${SAME_PR}` : ""}`);
  }
  return { sent: 1, soon: false };
}

/** The journal line of a red commit: the base head, or a commit below the head that has no verdict yet. */
function tell(io: BaseIo, v: Red, what: string) {
  if (v.commit === v.head) said(io, v.head, what);
  else
    io.say(
      `CI of ${io.project}/${io.repo}: base commit ${v.commit} (head ${v.head} has no verdict yet) ${what}`,
    );
}

/**
 * Green. After the base's rerun: green is reported (the hold and any pause
 * end), then the tests that failed first are reported flaky. A flaky report
 * that fails throws, and the next tick sends only the batches not sent yet,
 * without a second green report.
 */
async function green(io: BaseIo, head: string): Promise<BaseLook> {
  const rec = readRerun(io.dir, head);
  const after = rec?.base === "rerun";
  const unsent = rec?.base === "green" && rec.sent < rec.tests.length;
  if (rec === undefined || (!after && !unsent)) {
    await post(io, "base", { branch: io.branch, state: "green", head_sha: head });
    return { sent: 1, soon: false };
  }
  let sent = 0;
  if (after) {
    await post(io, "base", { branch: io.branch, state: "green", head_sha: head });
    sent += 1;
    mark(io, rec, "green");
  }
  return { sent: sent + (await flaky(io, rec)), soon: false };
}
