/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The once-only rerun is decided from GitHub too: when the local mark was lost
// (a crash after GitHub took the request) but GitHub shows run_attempt 2, no
// second rerun is asked for.

import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GithubActions, WorkflowRun } from "../src/github-actions.ts";
import { type RerunRecord, readRerun, rerunProgress, startRerun } from "../src/queue-rerun.ts";

const HEAD = "abc123";

const run = (attempt: number): WorkflowRun => ({
  id: 41,
  name: "ci",
  workflowId: 7,
  headSha: HEAD,
  ref: "feature",
  status: "completed",
  conclusion: "failure",
  url: "https://example.test/run/41",
  event: "pull_request",
  createdAt: "2026-01-01T00:00:00Z",
  attempt,
});

function stub(attempt: number) {
  const reruns: number[] = [];
  const actions = {
    runsOfCommit: async () => [run(attempt)],
    failedJobLogs: async () => [{ id: 1, name: "unit", excerpt: "(fail) a > b [3ms]" }],
    rerunFailedJobs: async (id: number) => {
      reruns.push(id);
    },
  } as unknown as GithubActions;
  return { actions, reruns };
}

const record = (): RerunRecord => ({
  head: HEAD,
  runs: [{ id: 41, attempt: 1, asked: false }],
  askedAt: 0,
  tests: [],
  sent: 0,
});

test("the local mark was not saved but GitHub shows run_attempt 2: no second rerun", async () => {
  const state = mkdtempSync(join(tmpdir(), "rerun-"));
  const { actions, reruns } = stub(2);
  const rec = record();
  expect(await rerunProgress(actions, state, rec)).toBe("asked");
  expect(reruns).toEqual([]);
  // The mark is kept now, so the next look waits for the attempt instead of asking.
  expect(readRerun(state, HEAD)?.runs[0]?.asked).toBe(true);
  expect(await rerunProgress(actions, state, rec)).toBe("settled");
  expect(reruns).toEqual([]);
});

test("GitHub still shows attempt 1 and no mark: the rerun is asked for, once", async () => {
  const state = mkdtempSync(join(tmpdir(), "rerun-"));
  const { actions, reruns } = stub(1);
  const rec = record();
  expect(await rerunProgress(actions, state, rec)).toBe("asked");
  expect(reruns).toEqual([41]);
  expect(readRerun(state, HEAD)?.runs[0]?.asked).toBe(true);
  await rerunProgress(actions, state, rec);
  expect(reruns).toEqual([41]);
});

test("no record and GitHub shows attempt 2: no rerun request, the attempt decides", async () => {
  const state = mkdtempSync(join(tmpdir(), "rerun-"));
  const { actions, reruns } = stub(2);
  const rec = await startRerun(actions, state, HEAD);
  expect(reruns).toEqual([]);
  expect(rec?.runs[0]?.asked).toBe(true);
  expect(readRerun(state, HEAD)?.runs[0]?.asked).toBe(true);
  // Attempt 2 is finished: the checks now are its result.
  expect(await rerunProgress(actions, state, rec as RerunRecord)).toBe("settled");
  expect(reruns).toEqual([]);
});

test("no record and attempt 1: the rerun is requested", async () => {
  const state = mkdtempSync(join(tmpdir(), "rerun-"));
  const { actions, reruns } = stub(1);
  await startRerun(actions, state, HEAD);
  expect(reruns).toEqual([41]);
});
