/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue lost its local rerun record (a crash) but GitHub shows run_attempt 2
// for the failed run of the PR head: the rerun was already requested, so it is
// never requested again and the attempt's result decides.

import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { EXIT_OK } from "../src/index.ts";
import type { FakeGithub } from "./fake-github.ts";
import { Harness } from "./harness.ts";
import { projectId } from "./messaging-support.ts";
import { accepted, BRANCH, GREEN, info, queue, RED } from "./queue-green-support.ts";

setDefaultTimeout(120_000);

const TEST = "parses an empty input";

/** Attempt 2 of the PR's run: attempt 1 failed `lint` on the test, attempt 2 has `lint` passed. */
function secondAttempt(fake: FakeGithub, head: string, status: "completed" | "in_progress") {
  fake.setRules("main", { contexts: ["build", "lint"], requirePullRequest: true });
  const job = (id: number, name: string, conclusion: string, log: string) => ({
    id,
    name,
    status: "completed" as const,
    conclusion,
    log,
  });
  return fake.actions.addRun({
    sha: head,
    ref: BRANCH,
    event: "pull_request",
    attempt: 2,
    status,
    conclusion: status === "completed" ? "success" : null,
    jobs: [job(7001, "build", "success", "ok\n"), job(7002, "lint", "success", "ok\n")],
    attemptJobs: {
      1: [
        job(7001, "build", "success", "ok\n"),
        job(7003, "lint", "failure", `bun test v1\n(fail) ${TEST} [2.10ms]\n 1 fail\n`),
      ],
    },
  });
}

function flakyRows(h: Harness) {
  const db = getProjectDb(h.srv.state.projects, projectId(h, "shop"));
  const c = new Database(db.path, { readonly: true });
  try {
    return {
      marks: c.query<{ test: string }, []>("SELECT test FROM work_flaky_tests").all(),
      requests: c
        .query<{ title: string }, []>(
          "SELECT title FROM work_requests WHERE title LIKE 'Flaky test:%'",
        )
        .all(),
    };
  } finally {
    c.close();
  }
}

test("no record, attempt 2 finished green: no rerun call, the attempt-1 test is flaky, one Request", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h);
  secondAttempt(fake, head, "completed");
  fake.setRuns(head, [...GREEN]);
  const [status, said] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  expect(fake.actions.reruns).toEqual([]);
  expect((await info(h, "site#1")).state).toBe("done");
  const rows = flakyRows(h);
  expect(rows.marks.map((m) => m.test)).toEqual([TEST]);
  expect(rows.requests.map((r) => r.title)).toEqual([`Flaky test: ${TEST}`]);
  fake.stop();
});

test("no record, attempt 2 in progress, then green: the same result", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h);
  const run = secondAttempt(fake, head, "in_progress");
  fake.setRuns(head, [...RED]);
  setTimeout(() => {
    run.status = "completed";
    run.conclusion = "success";
    fake.setRuns(head, [...GREEN]);
  }, 1500);
  const [status, said] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  expect(fake.actions.reruns).toEqual([]);
  const rows = flakyRows(h);
  expect(rows.marks.map((m) => m.test)).toEqual([TEST]);
  expect(rows.requests).toHaveLength(1);
  fake.stop();
});

test("no record, attempt 2 red: the Ticket is returned and nothing is rerun", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h);
  const run = secondAttempt(fake, head, "completed");
  run.conclusion = "failure";
  fake.setRuns(head, [...RED]);
  const [status, said] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(said).not.toContain("site#1: done");
  expect(await info(h, "site#1")).toMatchObject({ state: "review", waits: "person" });
  expect(fake.actions.reruns).toEqual([]);
  expect(flakyRows(h)).toEqual({ marks: [], requests: [] });
  fake.stop();
});
