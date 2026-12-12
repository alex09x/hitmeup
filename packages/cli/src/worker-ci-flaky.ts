/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The flaky reports of a base head that passed on its rerun (no Rust
// counterpart): the tests that failed first go to `ci/flaky` a batch at a
// time, and the record keeps how many were sent, so a report that fails is
// retried for the rest only. The rest of an earlier head is sent too after
// the base moved on (a Ticket landed), since the server takes any commit.

import { readdirSync } from "node:fs";
import { type Client, segment } from "@hitmeup/client";
import type { GithubActions } from "./github-actions.ts";
import { batchesOfFlakyChecks, keepRerun, type RerunRecord, readRerun } from "./queue-rerun.ts";

/** Runs of these events are not the branch's own: never rerun for the base, and the pull_request fact. */
export const PR_EVENTS: ReadonlySet<string> = new Set(["pull_request", "pull_request_target"]);

export const SAME_PR = "same commit passed in its pull_request run";

/** One repository's base branch as the watcher reads it. */
export interface BaseIo {
  c: Client;
  a: GithubActions;
  /** The worker's state folder (where the rerun records are kept). */
  dir: string;
  project: string;
  projectId: string;
  repo: string;
  branch: string;
  say: (line: string) => void;
}

/** What a base record names as its repository. */
export const whereOf = (io: BaseIo) => `${io.projectId}/${io.repo}`;

export const post = (io: BaseIo, route: string, body: Record<string, unknown>) =>
  io.c.call(
    "POST",
    `/v1/worker/projects/${segment(io.projectId)}/repos/${segment(io.repo)}/ci/${route}`,
    { body },
  );

export const said = (io: BaseIo, head: string, what: string) =>
  io.say(`CI of ${io.project}/${io.repo}: base head ${head} ${what}`);

/** Whether commit `head` has a completed, successful pull_request (or pull_request_target) run. */
export async function prPassed(a: GithubActions, head: string): Promise<boolean> {
  return (await a.runsOfCommit(head)).some(
    (r) =>
      PR_EVENTS.has(r.event) &&
      r.headSha === head &&
      r.status === "completed" &&
      r.conclusion === "success",
  );
}

/** Report the tests not sent yet as flaky, batch by batch, keeping what was sent; how many reports. */
export async function flaky(io: BaseIo, rec: RerunRecord): Promise<number> {
  const head = rec.head;
  const batches = batchesOfFlakyChecks(rec);
  const pr = batches.length > 0 && (await prPassed(io.a, head));
  for (const tests of batches) {
    try {
      await post(io, "flaky", { head_sha: head, ...(pr ? { pr_passed: true } : {}), tests });
    } catch (e) {
      throw new Error(`the flaky tests of ${head} could not be reported: ${(e as Error).message}`);
    }
    rec.sent += tests.length;
    keepRerun(io.dir, rec);
  }
  const names = rec.tests.map((t) => t.name).join(", ") || "none named";
  said(io, head, `passed on the rerun; flaky: ${names}${pr ? `; ${SAME_PR}` : ""}`);
  return batches.length;
}

/** The records of this repository's earlier base heads, green after the rerun, with tests not sent yet. */
function unsentOf(io: BaseIo, current: string | undefined): RerunRecord[] {
  let names: string[];
  try {
    names = readdirSync(io.dir);
  } catch {
    return [];
  }
  const out: RerunRecord[] = [];
  for (const n of names) {
    const head = /^green-rerun-(.+)\.json$/.exec(n)?.[1];
    if (head === undefined || head === current) continue;
    const rec = readRerun(io.dir, head);
    if (rec?.base === "green" && rec.repo === whereOf(io) && rec.sent < rec.tests.length) {
      out.push(rec);
    }
  }
  return out;
}

/**
 * Send the rest of the flaky reports of earlier heads (the current head's are
 * sent by its own look); how many reports. A failure is said, and the lane
 * looks again at the next tick.
 */
export async function flakyLeft(
  io: BaseIo,
  current: string | undefined,
): Promise<{ sent: number; failed: boolean }> {
  let sent = 0;
  for (const rec of unsentOf(io, current)) {
    try {
      sent += await flaky(io, rec);
    } catch (e) {
      io.say(`CI of ${io.project}/${io.repo} not read: ${(e as Error).message}`);
      return { sent, failed: true };
    }
  }
  return { sent, failed: false };
}
