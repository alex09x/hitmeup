/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The CI watcher lane against the fake GitHub and a fake server client: the
// interval gate (fake clock), red with first red / last green / log excerpt,
// green, a GitHub error retried at the next tick, and no agent Run.

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@hitmeup/client";
import { type CiRepo, ciDue, watchCi } from "../src/worker-ci.ts";
import { Lanes } from "../src/worker-lane-set.ts";
import { type FakeGithub, fakeGh, startFakeGithub } from "./fake-github.ts";

let fake: FakeGithub;
let dir: string;
let config: string;
let api: string;
let gh: string;
const env = (n: string) => ({ HMU_GITHUB_API: api, HMU_GH: gh })[n];

beforeAll(() => {
  fake = startFakeGithub();
  dir = mkdtempSync(join(tmpdir(), "worker-ci-"));
  gh = fakeGh(dir, "tok");
});
afterAll(() => {
  fake.stop();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  api = fake.apiBase;
  config = join(dir, `cfg-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(config, "worker"), { recursive: true, mode: 0o700 });
  chmodSync(join(config, "worker"), 0o700);
  fake.actions.runs.length = 0;
  fake.actions.logFailures.clear();
  fake.actions.branchCommits.clear();
});

interface Sent {
  path: string;
  body: Record<string, unknown>;
}

function server() {
  const sent: Sent[] = [];
  const client = {
    call: async (_m: string, path: string, o: { body: Record<string, unknown> }) => {
      sent.push({ path, body: o.body });
      return {};
    },
  } as unknown as Client;
  return { client, sent };
}

const repo = (
  project: string,
  every = 300,
  github = `https://github.com/${fake.repo}`,
): CiRepo => ({
  project,
  project_id: `id-${project}`,
  repo: "web",
  github,
  branch: "main",
  ci_watch_interval_s: every,
});

const quiet = () => {};

test("ciDue: never read is due; otherwise the project's interval must have passed", () => {
  const g = repo("a", 300);
  expect(ciDue(g, undefined, 1)).toBe(true);
  expect(ciDue(g, 1_000, 300_999)).toBe(false);
  expect(ciDue(g, 1_000, 301_000)).toBe(true);
});

test("the lane runs once per interval per project and skips a repository without a GitHub link", async () => {
  fake.actions.addRun({ sha: "aaa111", ref: "main" });
  const s = server();
  let t = 1_000_000;
  const all = [repo("fast", 60), repo("slow", 3_600), repo("nolink", 60, "https://example.com/x")];
  expect(await watchCi(s.client, config, all, env, quiet, () => t)).toBe(2);
  expect(s.sent.map((x) => x.path.split("/")[4]).sort()).toEqual(["id-fast", "id-slow"]);
  // Thirty seconds on: nothing is due.
  s.sent.length = 0;
  t += 30_000;
  expect(await watchCi(s.client, config, all, env, quiet, () => t)).toBe(0);
  // Two minutes on: only the 60 s project is due again.
  t += 90_000;
  expect(await watchCi(s.client, config, all, env, quiet, () => t)).toBe(1);
  expect(s.sent.map((x) => x.path.split("/")[4])).toEqual(["id-fast"]);
  expect(s.sent[0]?.path).toBe("/v1/worker/projects/id-fast/repos/web/ci/base");
});

test("a failed run on the base head is red with first red, last green and a log excerpt", async () => {
  const a = fake.actions;
  a.addRun({ sha: "g00d01", ref: "main" });
  a.addRun({
    sha: "bad001",
    ref: "main",
    conclusion: "failure",
    jobs: [{ id: 501, name: "unit", status: "completed", conclusion: "failure", log: "old red" }],
  });
  a.addRun({ sha: "feat01", ref: "feature", conclusion: "failure" });
  // Attempt 2: the one rerun of the failed jobs ran already (worker-ci-rerun.test.ts tells the rest).
  const head = a.addRun({
    sha: "bad002",
    ref: "main",
    conclusion: "failure",
    attempt: 2,
    jobs: [
      { id: 601, name: "lint", status: "completed", conclusion: "success", log: "fine" },
      {
        id: 602,
        name: "unit",
        status: "completed",
        conclusion: "failure",
        log: "line one\nFAIL packages/store/test/ci.test.ts\nexpected 1, got 2",
      },
    ],
  });
  const s = server();
  await watchCi(s.client, config, [repo("shop")], env, quiet, () => 1);
  expect(s.sent.length).toBe(1);
  const b = s.sent[0]?.body ?? {};
  expect(b).toMatchObject({
    branch: "main",
    state: "red",
    head_sha: "bad002",
    first_red_sha: "bad001",
    last_green_sha: "g00d01",
    run_url: `https://github.com/${fake.repo}/actions/runs/${head.id}`,
  });
  expect(b.excerpt).toContain("== unit (failure) ==");
  expect(b.excerpt).toContain("FAIL packages/store/test/ci.test.ts");
  expect(b.excerpt).not.toContain("fine");
  expect(b.excerpt).not.toContain("old red");
});

test("two workflows with the same name: a failed one is not hidden by a green one", async () => {
  const a = fake.actions;
  a.reruns.length = 0;
  const failed = a.addRun({ sha: "bad002", ref: "main", workflowId: 7001, conclusion: "failure" });
  // Newer, same name, another workflow, green.
  a.addRun({ sha: "bad002", ref: "main", workflowId: 7002, conclusion: "success" });
  const s = server();
  await watchCi(s.client, config, [repo("twin")], env, quiet, () => 1);
  // The head is red: the failed workflow's run is the one rerun, and the base is held meanwhile.
  expect(s.sent[0]?.body).toMatchObject({ state: "rerun", head_sha: "bad002" });
  expect(a.reruns).toEqual([failed.id]);
});

test("the head is the branch's head commit, not the commit of the newest run", async () => {
  const a = fake.actions;
  a.addRun({ sha: "g00d01", ref: "main" });
  a.addRun({ sha: "bad001", ref: "main", conclusion: "failure" });
  a.addRun({ sha: "bad002", ref: "main", conclusion: "failure", attempt: 2 });
  // A late rerun of an older, green commit is the newest run, but not the head.
  a.addRun({ sha: "g00d01", ref: "main" });
  a.branchCommits.set("main", ["bad002", "bad001", "g00d01"]);
  const s = server();
  await watchCi(s.client, config, [repo("shop")], env, quiet, () => 1);
  expect(s.sent[0]?.body).toMatchObject({
    state: "red",
    head_sha: "bad002",
    first_red_sha: "bad001",
    last_green_sha: "g00d01",
  });
  // A head with no run yet says nothing, however green the older commits are.
  a.branchCommits.set("main", ["newhead", "bad002", "bad001", "g00d01"]);
  s.sent.length = 0;
  expect(await watchCi(s.client, config, [repo("shop")], env, quiet, () => 2)).toBe(0);
});

test("a green head is reported green, and a rerun that passed makes the commit green", async () => {
  const a = fake.actions;
  a.addRun({ sha: "bad001", ref: "main", conclusion: "failure" });
  a.addRun({ sha: "g00d02", ref: "main", conclusion: "failure" });
  a.addRun({ sha: "g00d02", ref: "main", conclusion: "success" });
  const s = server();
  await watchCi(s.client, config, [repo("shop")], env, quiet, () => 1);
  expect(s.sent[0]?.body).toEqual({ branch: "main", state: "green", head_sha: "g00d02" });
});

test("a head still running, or no run at all, reports nothing and is read again at the next tick", async () => {
  const s = server();
  const t = 1;
  expect(await watchCi(s.client, config, [repo("shop")], env, quiet, () => t)).toBe(0);
  const running = fake.actions.addRun({
    sha: "run001",
    ref: "main",
    status: "in_progress",
    conclusion: null,
  });
  expect(await watchCi(s.client, config, [repo("shop")], env, quiet, () => t + 1)).toBe(0);
  Object.assign(running, { status: "completed", conclusion: "success" });
  expect(await watchCi(s.client, config, [repo("shop")], env, quiet, () => t + 2)).toBe(1);
  expect(s.sent[0]?.body.state).toBe("green");
});

test("a failed run with a newer rerun in progress is red; the rerun passing makes it green", async () => {
  const a = fake.actions;
  a.addRun({ sha: "g00d01", ref: "main" });
  a.addRun({ sha: "bad002", ref: "main", conclusion: "failure" });
  const rerun = a.addRun({
    sha: "bad002",
    ref: "main",
    status: "in_progress",
    conclusion: null,
  });
  const s = server();
  await watchCi(s.client, config, [repo("shop")], env, quiet, () => 1);
  expect(s.sent[0]?.body).toMatchObject({ state: "red", head_sha: "bad002" });
  Object.assign(rerun, { status: "completed", conclusion: "success" });
  s.sent.length = 0;
  await watchCi(s.client, config, [repo("shop")], env, quiet, () => 1_000_000);
  expect(s.sent[0]?.body).toEqual({ branch: "main", state: "green", head_sha: "bad002" });
});

test("a GitHub error does not stop the worker and is retried at the next tick", async () => {
  fake.actions.addRun({ sha: "aaa111", ref: "main" });
  const s = server();
  const lines: string[] = [];
  const say = (l: string) => lines.push(l);
  const both = [repo("one"), repo("two")];
  // GitHub is not reachable for the first tick.
  api = "http://127.0.0.1:1";
  let t = 5_000_000;
  expect(await watchCi(s.client, config, both, env, say, () => t)).toBe(0);
  expect(lines.length).toBe(2);
  expect(lines[0]).toContain("not read");
  expect(s.sent.length).toBe(0);
  // The next tick (a minute later, far inside the 5 minute interval) reads them again.
  api = fake.apiBase;
  t += 60_000;
  expect(await watchCi(s.client, config, both, env, say, () => t)).toBe(2);
  expect(s.sent.length).toBe(2);
});

test("the lane wakes at the real due time, not at a fixed minute", async () => {
  fake.actions.addRun({ sha: "aaa111", ref: "main" });
  const s = server();
  const wakes: number[] = [];
  const t = 10_000_000;
  const w = (at: number) => wakes.push(at);
  await watchCi(s.client, config, [repo("odd", 61)], env, quiet, () => t, w);
  expect(wakes.at(-1)).toBe(t + 60_000);
  await watchCi(s.client, config, [repo("odd", 61)], env, quiet, () => t + 60_000, w);
  expect(wakes.at(-1)).toBe(t + 61_000);
  await watchCi(s.client, config, [repo("odd", 61)], env, quiet, () => t + 61_000, w);
  expect(s.sent.length).toBe(2);
  expect(wakes.at(-1)).toBe(t + 61_000 + 60_000);
});

test("a log GitHub refuses to give is said and the red is reported again at the next tick", async () => {
  fake.actions.addRun({
    sha: "bad001",
    ref: "main",
    conclusion: "failure",
    attempt: 2,
    jobs: [{ id: 701, name: "unit", status: "completed", conclusion: "failure", log: "x" }],
  });
  fake.actions.logFailures.set(701, 403);
  const s = server();
  const lines: string[] = [];
  expect(
    await watchCi(
      s.client,
      config,
      [repo("shop")],
      env,
      (l) => lines.push(l),
      () => 1,
    ),
  ).toBe(0);
  expect(s.sent.length).toBe(0);
  expect(lines[0]).toContain("not read");
  fake.actions.logFailures.clear();
  expect(await watchCi(s.client, config, [repo("shop")], env, quiet, () => 2)).toBe(1);
  expect(s.sent[0]?.body.state).toBe("red");
});

test("the watcher is a lane without a tool: it counts as no agent Run", () => {
  const lanes = new Lanes();
  lanes.spawn("ci-watch\0", undefined, async () => {});
  expect(lanes.agentLanes()).toBe(0);
});

// The release workflow on tags: a verdict per awaited tag, sent to the server.
const withTags = (tags: string[]): CiRepo => ({ ...repo("rel"), release_tags: tags });
const tagged = (s: { sent: Sent[] }) => s.sent.filter((x) => x.path.endsWith("/release-tag"));

test("a successful run of an awaited tag is reported with the release link", async () => {
  const a = fake.actions;
  a.tags.length = 0;
  a.tags.push("v1.4.0", "v0.9.0");
  a.addRun({ sha: "aaa111", ref: "main" });
  const ok = a.addRun({ sha: "t00001", ref: "v1.4.0" });
  a.addRun({ sha: "t00002", ref: "v0.9.0", conclusion: "failure" });
  const s = server();
  await watchCi(s.client, config, [withTags(["v1.4.0"])], env, quiet, () => 1);
  // Only the awaited tag is reported; v0.9.0 (no group) is not.
  expect(tagged(s).map((x) => x.body)).toEqual([
    {
      repo: "web",
      tag: "v1.4.0",
      ok: true,
      run_url: `https://github.com/${fake.repo}/actions/runs/${ok.id}`,
      release_url: `https://github.com/${fake.repo}/releases/tag/v1.4.0`,
    },
  ]);
  expect(tagged(s)[0]?.path).toBe("/v1/worker/projects/id-rel/release-tag");
});

test("a failed run of an awaited tag is reported with the failed jobs and the run link", async () => {
  const a = fake.actions;
  a.tags.length = 0;
  a.tags.push("v2.0.0");
  const run = a.addRun({
    sha: "t00003",
    ref: "v2.0.0",
    name: "release",
    conclusion: "failure",
    jobs: [{ id: 801, name: "publish", status: "completed", conclusion: "failure", log: "x" }],
  });
  const s = server();
  await watchCi(s.client, config, [withTags(["v2.0.0"])], env, quiet, () => 1);
  const b = tagged(s)[0]?.body;
  expect(b).toMatchObject({
    repo: "web",
    tag: "v2.0.0",
    ok: false,
    run_url: `https://github.com/${fake.repo}/actions/runs/${run.id}`,
  });
  expect(String(b?.why)).toContain("publish (failure)");
});

// The release verdict is an allow-list: success, with skipped or neutral beside it.
const tagRuns = async (tag: string, runs: Array<[number, string]>) => {
  const a = fake.actions;
  a.tags.length = 0;
  a.tags.push(tag);
  for (const [workflowId, conclusion] of runs) {
    a.addRun({ sha: "t10000", ref: tag, workflowId, name: `wf${workflowId}`, conclusion });
  }
  const s = server();
  await watchCi(s.client, config, [withTags([tag])], env, quiet, () => 1);
  return tagged(s).map((x) => x.body);
};

test("one success with a skipped workflow beside it publishes", async () => {
  const out = await tagRuns("v4.0.0", [
    [9001, "success"],
    [9002, "skipped"],
  ]);
  expect(out.length).toBe(1);
  expect(out[0]).toMatchObject({ tag: "v4.0.0", ok: true });
});

test("a success with a stale workflow beside it waits for a person", async () => {
  const out = await tagRuns("v4.1.0", [
    [9011, "success"],
    [9012, "stale"],
  ]);
  expect(out.length).toBe(1);
  expect(out[0]).toMatchObject({ tag: "v4.1.0", ok: false });
});

test("only skipped runs on a tag do not publish: it keeps waiting for a run", async () => {
  expect(await tagRuns("v4.2.0", [[9021, "skipped"]])).toEqual([]);
});

test("a tag run still in progress, or no awaited tag, reports nothing", async () => {
  const a = fake.actions;
  a.tags.length = 0;
  a.tags.push("v3.0.0");
  a.addRun({ sha: "t00004", ref: "v3.0.0", status: "in_progress", conclusion: null });
  const s = server();
  await watchCi(s.client, config, [withTags(["v3.0.0"])], env, quiet, () => 1);
  expect(tagged(s)).toEqual([]);
  const none = server();
  await watchCi(none.client, config, [repo("plain")], env, quiet, () => 1);
  expect(tagged(none)).toEqual([]);
});
