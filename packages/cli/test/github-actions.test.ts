/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GithubError, github } from "../src/github.ts";
import { actionsGithub } from "../src/github-actions.ts";
import { type FakeGithub, fakeGh, startFakeGithub } from "./fake-github.ts";

let fake: FakeGithub;
let dir: string;
let gh: string;
const client = () =>
  actionsGithub(github({ repo: fake.repo, apiBase: fake.apiBase, gh }), fake.repo);

beforeAll(() => {
  fake = startFakeGithub();
  dir = mkdtempSync(join(tmpdir(), "gh-actions-"));
  gh = fakeGh(dir, "tok");
});
afterAll(() => {
  fake.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("runs of a branch and of tags come back with sha, status, conclusion and url", async () => {
  const a = fake.actions;
  a.tags.push("v1.0.0");
  a.addRun({ sha: "aaa111", ref: "main", name: "ci" });
  a.addRun({ sha: "bbb222", ref: "main", name: "ci", conclusion: "failure" });
  a.addRun({ sha: "ccc333", ref: "feature", name: "ci" });
  const rel = a.addRun({
    sha: "ddd444",
    ref: "v1.0.0",
    name: "release",
    status: "in_progress",
    conclusion: null,
  });
  a.addRun({ sha: "eee555", ref: "v0.0.1", name: "release" });

  const main = await client().branchRuns("main");
  expect(main.map((r) => [r.headSha, r.status, r.conclusion, r.ref, r.name])).toEqual([
    ["bbb222", "completed", "failure", "main", "ci"],
    ["aaa111", "completed", "success", "main", "ci"],
  ]);
  expect(main[0]?.url).toStartWith("https://github.com/acme/widgets/actions/runs/");

  const tags = await client().runsOfTags();
  expect(tags).toHaveLength(1);
  expect(tags[0]).toMatchObject({
    id: rel.id,
    headSha: "ddd444",
    status: "in_progress",
    conclusion: null,
    ref: "v1.0.0",
    name: "release",
    url: `https://github.com/acme/widgets/actions/runs/${rel.id}`,
  });
  expect((await client().tagRuns("v1.0.0")).map((r) => r.id)).toEqual([rel.id]);
});

test("failed jobs come back with the end of their log, bounded", async () => {
  const run = fake.actions.addRun({
    sha: "fff666",
    ref: "main",
    conclusion: "failure",
    jobs: [
      { id: 71, name: "lint", status: "completed", conclusion: "success", log: "fine" },
      {
        id: 72,
        name: "test",
        status: "completed",
        conclusion: "failure",
        log: `${"noise\n".repeat(5000)}FAIL packages/store/test/x.test.ts`,
      },
    ],
  });
  const jobs = await client().jobs(run.id);
  expect(jobs.map((j) => [j.name, j.conclusion])).toEqual([
    ["lint", "success"],
    ["test", "failure"],
  ]);
  const failed = await client().failedJobLogs(run.id, 200);
  expect(failed).toHaveLength(1);
  expect(failed[0]?.name).toBe("test");
  expect(failed[0]?.excerpt.length).toBeLessThanOrEqual(200);
  expect(failed[0]?.excerpt).toEndWith("FAIL packages/store/test/x.test.ts");
});

test("only the failed jobs of a run are rerun, through the failed-jobs route", async () => {
  const run = fake.actions.addRun({ sha: "abc777", ref: "main", conclusion: "failure" });
  fake.log.length = 0;
  await client().rerunFailedJobs(run.id);
  expect(fake.actions.reruns).toEqual([run.id]);
  expect(fake.log).toEqual([`POST /repos/acme/widgets/actions/runs/${run.id}/rerun-failed-jobs`]);
});

test("two commits are put in order", async () => {
  fake.actions.setCompare("c1", "c2", "ahead");
  fake.actions.setCompare("c2", "c1", "behind");
  fake.actions.setCompare("c1", "c3", "diverged");
  expect(await client().compareCommits("c1", "c2")).toBe("before");
  expect(await client().compareCommits("c2", "c1")).toBe("after");
  expect(await client().compareCommits("c1", "c3")).toBe("diverged");
  expect(await client().compareCommits("c1", "c1")).toBe("same");
});

test("GitHub error statuses are GithubError", async () => {
  const err = await client()
    .rerunFailedJobs(999_999)
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(GithubError);
  expect((err as GithubError).status).toBe(404);
  const cmp = await client()
    .compareCommits("x1", "x2")
    .catch((e: unknown) => e);
  expect(cmp).toBeInstanceOf(GithubError);
  expect((cmp as GithubError).status).toBe(404);
  const jobs = await client()
    .jobs(999_999)
    .catch((e: unknown) => e);
  expect(jobs).toBeInstanceOf(GithubError);
});

test("a tag run on page 2 of the runs and of the tags is found", async () => {
  const a = fake.actions;
  a.runs.length = 0;
  a.tags.length = 0;
  for (let i = 0; i < 120; i++) a.tags.push(`t${i}`);
  a.tags.push("v9.9.9");
  const rel = a.addRun({ sha: "tag999", ref: "v9.9.9", name: "release" });
  for (let i = 0; i < 150; i++) a.addRun({ sha: `p${i}`, ref: "main" });
  expect((await client().runsOfTags()).map((r) => r.id)).toEqual([rel.id]);
  expect((await client().tagRuns("v9.9.9")).map((r) => r.id)).toEqual([rel.id]);
  expect((await client().branchRuns("main")).length).toBe(150);
});

test("failedJobLogs surfaces permission and server errors; an empty log gives an empty excerpt", async () => {
  const run = fake.actions.addRun({
    sha: "log001",
    ref: "main",
    conclusion: "failure",
    jobs: [{ id: 901, name: "test", status: "completed", conclusion: "failure", log: "" }],
  });
  const empty = await client().failedJobLogs(run.id);
  expect(empty.map((j) => j.excerpt)).toEqual([""]);
  for (const status of [403, 500]) {
    fake.actions.logFailures.set(901, status);
    const err = await client()
      .failedJobLogs(run.id)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubError);
    expect((err as GithubError).status).toBe(status);
  }
  fake.actions.logFailures.delete(901);
});
