/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The one rerun of a red PR (no Rust counterpart): when the checks of the
// landing commit are red, only the failed jobs of its workflow runs are rerun,
// once per commit. What failed first is written down on this machine before
// the rerun is asked for, and each run is marked as soon as GitHub took its
// rerun, so a restart asks only for what was not asked yet. Red checks count
// only once every rerun run shows a new, finished attempt. If the checks then
// pass, the failing tests are flaky; if they fail again, the Ticket returns as
// it always did.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { files } from "@hitmeup/client";
import { type FailedJob, type GithubActions, isBadConclusion } from "./github-actions.ts";

export interface FailedTest {
  /** The test's name, or the failed job's name when no test name could be read. */
  name: string;
  /** The failing job. */
  check: string;
}

/** What is kept of the one rerun of a commit. */
export interface RerunRecord {
  head: string;
  /** The failed workflow runs to rerun, with the attempt they had and whether GitHub took the rerun. */
  runs: { id: number; attempt: number; asked: boolean }[];
  /** When the last rerun was asked for (ms). */
  askedAt: number;
  tests: FailedTest[];
  /** How many of `tests` were reported to the server as flaky. */
  sent: number;
  /**
   * What the base CI watcher said of this commit as the head of a base branch:
   * "rerun" while the rerun runs (the Queue holds), then "green" or "red" once
   * it settled. The Queue's PR rerun leaves it out.
   */
  base?: "rerun" | "green" | "red";
  /** The repository (`<project id>/<repo>`) whose base head this is, set with `base`. */
  repo?: string;
}

/**
 * Which runs of a commit a rerun looks at: the runs of the `skip` events are
 * left out, and with `branch` only that branch's runs count (the base watcher
 * passes both). `mark` is written into a new record before the rerun is asked,
 * so a stop right after GitHub took it leaves the mark behind.
 */
export interface RerunScope {
  skip?: ReadonlySet<string>;
  branch?: string;
  mark?: Pick<RerunRecord, "base" | "repo">;
}

/** The server takes this many tests in one report. */
const BATCH = 20;
const NAME_MAX = 200;

const file = (head: string) => `green-rerun-${head}.json`;

/** The record of the rerun of `head` on this machine, if there is one. */
export function readRerun(state: string, head: string): RerunRecord | undefined {
  try {
    const r = JSON.parse(readFileSync(join(state, file(head)), "utf8")) as RerunRecord;
    return r.head === head && Array.isArray(r.tests) && Array.isArray(r.runs) ? r : undefined;
  } catch {
    return undefined;
  }
}

export const keepRerun = (state: string, r: RerunRecord): void =>
  files.save(state, file(r.head), JSON.stringify(r));

/** The names of the failed tests a job log shows (bun, jest, go, pytest and cargo shapes). */
export function testsIn(log: string): string[] {
  const found = new Set<string>();
  const shapes = [
    /^\s*\(fail\)\s+(.+?)(?:\s+\[[\d.]+m?s\])?\s*$/, // bun test
    /^\s*(?:✕|✗|×)\s+(.+?)(?:\s+\(\d+\s*m?s\))?\s*$/, // jest, vitest
    /^\s*--- FAIL:\s+(\S+)/, // go test
    /^\s*FAILED\s+(\S+?::\S+?)(?:\s+-\s.*)?$/, // pytest
    /^\s*test\s+(\S+)\s+\.\.\.\s+FAILED\s*$/, // cargo test
  ];
  for (const raw of log.split("\n")) {
    // A timestamp that Actions puts before every line.
    const l = raw.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, "");
    for (const re of shapes) {
      const n = re.exec(l)?.[1]?.trim();
      if (n !== undefined && n !== "") {
        found.add(n.slice(0, NAME_MAX));
        break;
      }
    }
  }
  return [...found];
}

/** The failed tests of the failed jobs `jobs`: the names the logs show, else the job's own name. */
export function testsOf(jobs: FailedJob[]): FailedTest[] {
  const out: FailedTest[] = [];
  for (const j of jobs) {
    const names = testsIn(j.excerpt);
    for (const name of names.length > 0 ? names : [j.name.slice(0, NAME_MAX)]) {
      out.push({ name, check: j.name.slice(0, NAME_MAX) });
    }
  }
  return out;
}

/** The failed jobs of a run with what their logs say; a log that cannot be read leaves the job without text. */
async function failedOf(
  actions: GithubActions,
  runId: number,
  attempt?: number,
): Promise<FailedJob[]> {
  try {
    return await actions.failedJobLogs(runId, undefined, attempt);
  } catch {
    return (await actions.failedJobs(runId, attempt)).map((j) => ({ ...j, excerpt: "" }));
  }
}

/**
 * The newest run of each workflow of a commit, in the scope (see `RerunScope`).
 * Workflows are told apart by id, as the base verdict does: two may share a name.
 */
async function newestRuns(actions: GithubActions, head: string, scope: RerunScope = {}) {
  const newest = new Set<number | string>();
  return (await actions.runsOfCommit(head)).filter((r) => {
    if (scope.skip?.has(r.event) === true) return false;
    if (scope.branch !== undefined && r.ref !== scope.branch) return false;
    const key = r.workflowId > 0 ? r.workflowId : `name:${r.name}`;
    if (newest.has(key)) return false;
    newest.add(key);
    return true;
  });
}

/**
 * The record of `head`, or, when this machine has none but GitHub shows a run at
 * attempt 2 or more, the record a rerun writes: the rerun was already requested
 * (the mark was lost). The failed tests and jobs of attempt 1 are read from
 * GitHub, the rerun is never requested again, and that attempt's result decides.
 * Undefined when there is no record and every run is at attempt 1. Only the
 * runs in `scope` are looked at (the base watcher skips pull_request runs).
 */
export async function recoverRerun(
  actions: GithubActions,
  state: string,
  head: string,
  scope: RerunScope = {},
): Promise<RerunRecord | undefined> {
  return (
    readRerun(state, head) ??
    (await recovered(actions, state, head, await newestRuns(actions, head, scope), scope.mark))
  );
}

async function recovered(
  actions: GithubActions,
  state: string,
  head: string,
  latest: { id: number; attempt: number }[],
  mark?: RerunScope["mark"],
): Promise<RerunRecord | undefined> {
  const again = latest.filter((r) => r.attempt >= 2);
  if (again.length === 0) return undefined;
  const jobs: FailedJob[] = [];
  for (const r of again) jobs.push(...(await failedOf(actions, r.id, 1)));
  const rec: RerunRecord = {
    head,
    // The attempt before the one GitHub shows, so that the shown attempt is the rerun's.
    runs: again.map((r) => ({ id: r.id, attempt: r.attempt - 1, asked: true })),
    askedAt: Date.now(),
    tests: testsOf(jobs),
    sent: 0,
    ...mark,
  };
  keepRerun(state, rec);
  return rec;
}

/**
 * Start the one rerun of `head`: the finished, failed workflow runs of the
 * commit (the newest run of each workflow) are written down with their attempt,
 * then their failed jobs are rerun. Undefined when no run failed (a failing
 * check that is not a workflow run cannot be rerun). Runs outside `scope` are
 * neither looked at nor rerun; its `mark` is kept before the rerun is asked.
 */
export async function startRerun(
  actions: GithubActions,
  state: string,
  head: string,
  scope: RerunScope = {},
): Promise<RerunRecord | undefined> {
  const latest = await newestRuns(actions, head, scope);
  // Attempt 2 or more is shown: the rerun was already requested, never request it again.
  const again = await recovered(actions, state, head, latest, scope.mark);
  if (again !== undefined) return again;
  const failed = latest.filter((r) => r.status === "completed" && isBadConclusion(r.conclusion));
  if (failed.length === 0) return undefined;
  const jobs: FailedJob[] = [];
  for (const r of failed) jobs.push(...(await failedOf(actions, r.id)));
  const rec: RerunRecord = {
    head,
    runs: failed.map((r) => ({ id: r.id, attempt: r.attempt, asked: false })),
    askedAt: 0,
    tests: testsOf(jobs),
    sent: 0,
    ...scope.mark,
  };
  keepRerun(state, rec);
  await askRerun(actions, state, rec);
  return rec;
}

/**
 * Ask for the rerun of the runs not asked for yet; each is written down as soon
 * as GitHub took it. The local mark can be lost (a crash, or a lost answer,
 * after GitHub took the request), so GitHub is read first: a run whose attempt
 * is above the recorded one was already rerun, and is only marked.
 */
async function askRerun(actions: GithubActions, state: string, rec: RerunRecord): Promise<void> {
  const open = rec.runs.some((r) => !r.asked);
  const current = open ? await actions.runsOfCommit(rec.head) : [];
  for (const r of rec.runs) {
    if (r.asked) continue;
    const seen = current.find((x) => x.id === r.id);
    if (seen !== undefined && seen.attempt > r.attempt) {
      r.asked = true;
      rec.askedAt = rec.askedAt > 0 ? rec.askedAt : Date.now();
      keepRerun(state, rec);
      continue;
    }
    await actions.rerunFailedJobs(r.id);
    r.asked = true;
    rec.askedAt = Date.now();
    keepRerun(state, rec);
  }
}

/** How long GitHub may take to show the new attempt of a run that was asked to rerun. */
const VISIBLE_MS = 10 * 60_000;

/**
 * Where the rerun of a recorded commit stands. "asked": runs that were not
 * asked yet were asked now. "waiting": a rerun is not finished (or not shown
 * yet): the red checks seen now may still be the first attempt's. "settled":
 * every rerun run has finished, so the checks now are the rerun's.
 */
export async function rerunProgress(
  actions: GithubActions,
  state: string,
  rec: RerunRecord,
  now = Date.now(),
): Promise<"asked" | "waiting" | "settled"> {
  if (rec.runs.some((r) => !r.asked)) {
    await askRerun(actions, state, rec);
    return "asked";
  }
  const current = await actions.runsOfCommit(rec.head);
  let shown = true;
  for (const r of rec.runs) {
    const c = current.find((x) => x.id === r.id);
    if (c === undefined || c.attempt <= r.attempt) shown = false;
    else if (c.status !== "completed") return "waiting";
  }
  if (shown) return "settled";
  // GitHub does not show a new attempt: after a while the checks are taken as they are.
  return now - rec.askedAt > VISIBLE_MS ? "settled" : "waiting";
}

/** The names a record has not sent yet, in groups the server takes at once. */
export function batchesOfFlakyChecks(rec: RerunRecord): { name: string; check: string }[][] {
  const rest = rec.tests.slice(rec.sent).map((t) => ({ name: t.name, check: t.check }));
  const out: { name: string; check: string }[][] = [];
  for (let i = 0; i < rest.length; i += BATCH) out.push(rest.slice(i, i + BATCH));
  return out;
}
