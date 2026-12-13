/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue's GitHub landing with a red PR (no Rust counterpart): only the
// failed jobs are rerun, once per commit, even across a restart. Passing on
// the rerun marks the failing test flaky (one Request per test) and the
// Ticket goes on; failing again returns the Ticket with the check names.

import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { EXIT_OK } from "../src/index.ts";
import type { FakeGithub } from "./fake-github.ts";
import { Harness } from "./harness.ts";
import { projectId } from "./messaging-support.ts";
import { accepted, BRANCH, GREEN, info, type Json, queue, RED } from "./queue-green-support.ts";

setDefaultTimeout(120_000);

const TEST = "parses an empty input";

/** The CI run of the PR's commit: `lint` failed on the test, `build` passed. */
function failedRun(fake: FakeGithub, head: string) {
  fake.setRules("main", { contexts: ["build", "lint"], requirePullRequest: true });
  fake.setRuns(head, [...RED]);
  return fake.actions.addRun({
    sha: head,
    ref: BRANCH,
    event: "pull_request",
    conclusion: "failure",
    jobs: [
      { id: 7001, name: "build", status: "completed", conclusion: "success", log: "ok\n" },
      {
        id: 7002,
        name: "lint",
        status: "completed",
        conclusion: "failure",
        log: `bun test v1\n(fail) ${TEST} [2.10ms]\n 1 fail\n`,
      },
    ],
  });
}

/** What the project's database holds of flaky tests and their Requests. */
function flakyRows(h: Harness) {
  const db = getProjectDb(h.srv.state.projects, projectId(h, "shop"));
  const c = new Database(db.path, { readonly: true });
  try {
    return {
      marks: c
        .query<{ test: string; seen: number; request_id: string | null }, []>(
          "SELECT test, seen, request_id FROM work_flaky_tests ORDER BY test",
        )
        .all(),
      requests: c
        .query<{ id: string; title: string }, []>(
          "SELECT id, title FROM work_requests WHERE title LIKE 'Flaky test:%'",
        )
        .all(),
    };
  } finally {
    c.close();
  }
}

test("red checks, rerun of only the failed jobs passes: the Ticket lands, the test is flaky, one Request", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h);
  const run = failedRun(fake, head);
  // The rerun of the failed jobs passes.
  fake.actions.onRerun = () => fake.setRuns(head, [...GREEN]);
  const [status, said] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("rerunning only the failed jobs once");
  expect(said).toContain("site#1: done");
  // c1, c4: one rerun, of that run, through the failed-jobs route.
  expect(fake.actions.reruns).toEqual([run.id]);
  expect(fake.log.filter((l) => l.includes("rerun"))).toEqual([
    `POST /repos/acme/widgets/actions/runs/${run.id}/rerun-failed-jobs`,
  ]);
  // c2: not returned; the test is marked and has exactly one Request.
  expect((await info(h, "site#1")).state).toBe("done");
  const rows = flakyRows(h);
  expect(rows.marks.map((m) => [m.test, m.seen])).toEqual([[TEST, 1]]);
  expect(rows.requests).toHaveLength(1);
  expect(rows.marks[0]?.request_id).toBe(rows.requests[0]?.id ?? "");
  expect(rows.requests[0]?.title).toBe(`Flaky test: ${TEST}`);
  fake.stop();
});

test("a failed job whose log shows no test name is marked flaky by the job's name", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h);
  const run = failedRun(fake, head);
  const lint = run.jobs[1];
  if (lint) lint.log = "something broke\n";
  fake.actions.onRerun = () => fake.setRuns(head, [...GREEN]);
  const [status] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(flakyRows(h).marks.map((m) => m.test)).toEqual(["lint"]);
  fake.stop();
});

test("red again after the rerun returns the Ticket with the failing check names, and marks nothing", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h);
  const run = failedRun(fake, head);
  // The rerun fails again: the checks stay red.
  const [status, said] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(said).not.toContain("site#1: done");
  const t = await info(h, "site#1");
  expect(t.state).toBe("review");
  expect(String(t.note)).toContain("lint");
  expect(((t.github as Json).why as string).includes("lint")).toBe(true);
  expect(fake.actions.reruns).toEqual([run.id]);
  expect(flakyRows(h)).toEqual({ marks: [], requests: [] });
  fake.stop();
});

test("a Queue that restarts after the rerun does not rerun again and still returns a red commit", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h);
  const run = failedRun(fake, head);
  const [ended] = await queue(h, fake, { HMU_QUEUE_ENDS_AFTER_RERUN: "1" });
  expect(ended).not.toBe(EXIT_OK);
  h.out.take();
  expect(fake.actions.reruns).toEqual([run.id]);
  const [status] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  // c1: still one rerun; c3: the Ticket is back with the check name.
  expect(fake.actions.reruns).toEqual([run.id]);
  const t = await info(h, "site#1");
  expect(t.state).toBe("review");
  expect(String(t.note)).toContain("lint");
  fake.stop();
});

test("a Queue that restarts after the rerun passed still marks the flaky test, once", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h);
  const run = failedRun(fake, head);
  const [ended] = await queue(h, fake, { HMU_QUEUE_ENDS_AFTER_RERUN: "1" });
  expect(ended).not.toBe(EXIT_OK);
  h.out.take();
  // The rerun that was asked for before the restart finished green.
  fake.setRuns(head, [...GREEN]);
  const [status, said] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  expect(fake.actions.reruns).toEqual([run.id]);
  const rows = flakyRows(h);
  expect(rows.marks.map((m) => [m.test, m.seen])).toEqual([[TEST, 1]]);
  expect(rows.requests).toHaveLength(1);
  fake.stop();
});

test("red checks that still show the first attempt while the rerun runs do not return the Ticket", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h);
  const run = failedRun(fake, head);
  // GitHub keeps serving the red checks while the rerun is in progress, then it passes.
  fake.actions.onRerun = (r) => {
    r.status = "in_progress";
    setTimeout(() => {
      r.status = "completed";
      r.conclusion = "success";
      fake.setRuns(head, [...GREEN]);
    }, 1500);
  };
  const [status, said] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  expect((await info(h, "site#1")).state).toBe("done");
  expect(fake.actions.reruns).toEqual([run.id]);
  expect(flakyRows(h).marks.map((m) => m.test)).toEqual([TEST]);
  fake.stop();
});

test("more than twenty failing tests are all marked flaky, one Request each", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h);
  const run = failedRun(fake, head);
  const names = Array.from({ length: 25 }, (_, i) => `case ${String(i).padStart(2, "0")}`);
  const lint = run.jobs[1];
  if (lint) lint.log = `${names.map((n) => `(fail) ${n} [1.00ms]`).join("\n")}\n`;
  fake.actions.onRerun = () => fake.setRuns(head, [...GREEN]);
  const [status] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  const rows = flakyRows(h);
  expect(rows.marks.map((m) => m.test)).toEqual(names);
  expect(rows.requests).toHaveLength(25);
  fake.stop();
});
