/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The CI watcher's one rerun of a red base head, against the fake GitHub and a
// recording server client: one rerun-failed-jobs request, only "rerun" reports
// while it runs, no second rerun after a repeated tick or a restart, green with
// flaky reports (retried batch by batch), red with the rerun mark, and the
// pull_request fact.

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@hitmeup/client";
import { type CiRepo, watchCi } from "../src/worker-ci.ts";
import { type FakeGithub, fakeGh, startFakeGithub } from "./fake-github.ts";
import type { FakeWorkflowRun } from "./fake-github-actions.ts";

let fake: FakeGithub;
let dir: string;
let config: string;
let gh: string;
const env = (n: string) => ({ HMU_GITHUB_API: fake.apiBase, HMU_GH: gh })[n];

beforeAll(() => {
  fake = startFakeGithub();
  dir = mkdtempSync(join(tmpdir(), "worker-ci-rerun-"));
  gh = fakeGh(dir, "tok");
});
afterAll(() => {
  fake.stop();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  config = join(dir, `cfg-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(config, "worker"), { recursive: true, mode: 0o700 });
  chmodSync(join(config, "worker"), 0o700);
  const a = fake.actions;
  a.runs.length = 0;
  a.reruns.length = 0;
  delete a.onRerun;
  delete fake.hooks.answered;
  a.logFailures.clear();
  a.branchCommits.clear();
});

interface Sent {
  path: string;
  body: Record<string, unknown>;
}

/** A server client that records each call; `fail` makes a call throw instead. */
function server(fail: (path: string) => boolean = () => false) {
  const sent: Sent[] = [];
  const client = {
    call: async (_m: string, path: string, o: { body: Record<string, unknown> }) => {
      if (fail(path)) throw new Error("server unreachable");
      sent.push({ path, body: o.body });
      return {};
    },
  } as unknown as Client;
  const states = () => sent.filter((x) => x.path.endsWith("/ci/base")).map((x) => x.body.state);
  const flaky = () => sent.filter((x) => x.path.endsWith("/ci/flaky")).map((x) => x.body);
  return { client, sent, states, flaky };
}

const repo: CiRepo = {
  project: "shop",
  project_id: "id-shop",
  repo: "web",
  github: "https://github.com/acme/widgets",
  branch: "main",
  ci_watch_interval_s: 300,
};

const HEAD = "bad0000000000000000000000000000000000002";
const TEST = "parses an empty input";

/** The base head's push run: `unit` failed on TEST; the last green commit before it. */
function redHead(log = `bun test v1\n(fail) ${TEST} [2.10ms]\n 1 fail\n`): FakeWorkflowRun {
  const a = fake.actions;
  a.addRun({ sha: "g00d0000000000000000000000000000000000001", ref: "main" });
  return a.addRun({
    sha: HEAD,
    ref: "main",
    conclusion: "failure",
    jobs: [
      { id: 901, name: "lint", status: "completed", conclusion: "success", log: "fine" },
      { id: 902, name: "unit", status: "completed", conclusion: "failure", log },
    ],
  });
}

/** The rerun starts and runs until `settle` is called with its outcome. */
function slowRerun() {
  let run: FakeWorkflowRun | undefined;
  fake.actions.onRerun = (r) => {
    run = r;
    Object.assign(r, { status: "in_progress", conclusion: null });
  };
  return (conclusion: "success" | "failure") => {
    if (run === undefined) throw new Error("no rerun was asked");
    Object.assign(run, { status: "completed", conclusion });
  };
}

/** A successful pull_request run of the same commit. */
const prRun = () =>
  fake.actions.addRun({ sha: HEAD, ref: "feature", event: "pull_request", name: "pr" });

const ticker = (s: { client: Client }, lines: string[] = [], wakes: number[] = []) => {
  let t = 1_000_000;
  return {
    lines,
    wakes,
    /** One tick `ms` after the one before. */
    tick: (ms = 60_000) => {
      t += ms;
      return watchCi(
        s.client,
        config,
        [repo],
        env,
        (l) => lines.push(l),
        () => t,
        (at) => wakes.push(at - t),
      );
    },
  };
};

test("c1: a red head makes one rerun; until it settles only rerun reports reach ci/base", async () => {
  const run = redHead();
  const settle = slowRerun();
  const s = server();
  const w = ticker(s);
  expect(await w.tick()).toBe(1);
  expect(fake.actions.reruns).toEqual([run.id]);
  expect(fake.log.filter((l) => l.includes("rerun"))).toContain(
    `POST /repos/acme/widgets/actions/runs/${run.id}/rerun-failed-jobs`,
  );
  expect(s.sent[0]).toEqual({
    path: "/v1/worker/projects/id-shop/repos/web/ci/base",
    body: { branch: "main", state: "rerun", head_sha: HEAD },
  });
  expect(w.lines).toEqual([`CI of shop/web: base head ${HEAD} red, failed jobs rerun once`]);
  // Looked at again within a minute, not after the 5 minute interval.
  expect(w.wakes.at(-1)).toBeLessThanOrEqual(60_000);
  // Repeated ticks while the rerun runs: the hold is refreshed, nothing is rerun again.
  expect(await w.tick()).toBe(1);
  expect(await w.tick(10_000)).toBe(1);
  expect(w.wakes.at(-1)).toBeLessThanOrEqual(60_000);
  // A restart: another watcher with the same state folder asks no second rerun.
  const restarted = ticker(s);
  expect(await restarted.tick(400_000)).toBe(1);
  expect(fake.actions.reruns).toEqual([run.id]);
  expect(s.states()).toEqual(["rerun", "rerun", "rerun", "rerun"]);
  // It fails again: red with the rerun mark, and still one rerun.
  settle("failure");
  expect(await w.tick()).toBe(1);
  expect(s.states().at(-1)).toBe("red");
  expect(s.sent.at(-1)?.body).toMatchObject({ head_sha: HEAD, rerun: true });
  expect(s.sent.at(-1)?.body.pr_passed).toBeUndefined();
  expect(String(s.sent.at(-1)?.body.excerpt)).toContain(TEST);
  expect(w.lines.at(-1)).toBe(
    `CI of shop/web: base head ${HEAD} red again after the rerun of the failed jobs`,
  );
  expect(s.flaky()).toEqual([]);
  // A later interval reports red again, with the mark, and asks no rerun.
  expect(await w.tick(400_000)).toBe(1);
  expect(s.sent.at(-1)?.body).toMatchObject({ state: "red", rerun: true });
  expect(fake.actions.reruns).toEqual([run.id]);
});

test("c1: a lost record asks no second rerun: the attempt GitHub shows stands for it", async () => {
  const run = redHead();
  const settle = slowRerun();
  const s = server();
  const w = ticker(s);
  await w.tick();
  expect(fake.actions.reruns).toEqual([run.id]);
  // The machine loses its state folder while the rerun runs.
  rmSync(join(config, "worker"), { recursive: true, force: true });
  mkdirSync(join(config, "worker"), { recursive: true, mode: 0o700 });
  chmodSync(join(config, "worker"), 0o700);
  expect(await w.tick()).toBe(1);
  expect(s.states()).toEqual(["rerun", "rerun"]);
  settle("failure");
  rmSync(join(config, "worker"), { recursive: true, force: true });
  mkdirSync(join(config, "worker"), { recursive: true, mode: 0o700 });
  chmodSync(join(config, "worker"), 0o700);
  expect(await w.tick()).toBe(1);
  expect(s.sent.at(-1)?.body).toMatchObject({ state: "red", rerun: true });
  expect(fake.actions.reruns).toEqual([run.id]);
});

test("green after the rerun: green, then the failed test reported flaky once", async () => {
  const run = redHead();
  const settle = slowRerun();
  const s = server();
  const w = ticker(s);
  await w.tick();
  settle("success");
  expect(await w.tick()).toBe(2);
  expect(s.states()).toEqual(["rerun", "green"]);
  expect(s.flaky()).toEqual([{ head_sha: HEAD, tests: [{ name: TEST, check: "unit" }] }]);
  expect(s.sent.at(-1)?.path).toBe("/v1/worker/projects/id-shop/repos/web/ci/flaky");
  expect(w.lines.at(-1)).toBe(
    `CI of shop/web: base head ${HEAD} passed on the rerun; flaky: ${TEST}`,
  );
  // Later intervals: green as ever, no second flaky report, no second rerun.
  expect(await w.tick(400_000)).toBe(1);
  expect(s.states()).toEqual(["rerun", "green", "green"]);
  expect(s.flaky()).toHaveLength(1);
  expect(fake.actions.reruns).toEqual([run.id]);
});

test("c4: the pull_request fact goes into the flaky report, the red report and the journal", async () => {
  prRun();
  redHead();
  const settle = slowRerun();
  const s = server();
  const w = ticker(s);
  await w.tick();
  // The pull_request run is not rerun: it is no run of the branch.
  expect(fake.actions.reruns).toHaveLength(1);
  settle("success");
  await w.tick();
  expect(s.flaky()).toEqual([
    { head_sha: HEAD, pr_passed: true, tests: [{ name: TEST, check: "unit" }] },
  ]);
  expect(w.lines.at(-1)).toBe(
    `CI of shop/web: base head ${HEAD} passed on the rerun; flaky: ${TEST}; same commit passed in its pull_request run`,
  );
});

test("c4: red after the rerun carries pr_passed when the pull_request run of the commit passed", async () => {
  redHead();
  prRun();
  const s = server();
  const w = ticker(s);
  // The rerun fails at once (the fake keeps the failure).
  await w.tick();
  await w.tick();
  expect(s.states()).toEqual(["rerun", "red"]);
  expect(s.sent.at(-1)?.body).toMatchObject({ rerun: true, pr_passed: true });
  expect(w.lines.at(-1)).toBe(
    `CI of shop/web: base head ${HEAD} red again after the rerun of the failed jobs; same commit passed in its pull_request run`,
  );
});

test("a passing workflow of the same name but another id does not hide the failed one", async () => {
  const a = fake.actions;
  const failed = a.addRun({
    sha: HEAD,
    ref: "main",
    workflowId: 7001,
    conclusion: "failure",
    jobs: [{ id: 911, name: "unit", status: "completed", conclusion: "failure", log: "x" }],
  });
  a.addRun({ sha: HEAD, ref: "main", workflowId: 7002, conclusion: "success" });
  const s = server();
  const w = ticker(s);
  expect(await w.tick()).toBe(1);
  expect(a.reruns).toEqual([failed.id]);
  expect(s.states()).toEqual(["rerun"]);
});

test("c5: no failed workflow run that can be rerun: red at once, as before", async () => {
  const a = fake.actions;
  // The failed run is superseded by a newer run of the same workflow, still going: nothing to rerun.
  a.addRun({ sha: HEAD, ref: "main", conclusion: "failure" });
  a.addRun({ sha: HEAD, ref: "main", status: "in_progress", conclusion: null });
  const s = server();
  const w = ticker(s);
  expect(await w.tick()).toBe(1);
  expect(a.reruns).toEqual([]);
  expect(s.states()).toEqual(["red"]);
  expect(s.sent[0]?.body.rerun).toBeUndefined();
  expect(readdirSync(join(config, "worker")).filter((f) => f.startsWith("green-rerun-"))).toEqual(
    [],
  );
});

test("c5: a failed flaky report is retried at the next tick for the unsent batches only, without a second green", async () => {
  // 25 failing tests: two batches (20 and 5).
  const names = Array.from({ length: 25 }, (_, i) => `case ${String(i).padStart(2, "0")}`);
  redHead(`${names.map((n) => `(fail) ${n} [1.00ms]`).join("\n")}\n`);
  const settle = slowRerun();
  let flakyCalls = 0;
  // The second flaky report does not get through the first time.
  const s = server((p) => p.endsWith("/ci/flaky") && ++flakyCalls === 2);
  const w = ticker(s);
  await w.tick();
  settle("success");
  expect(await w.tick()).toBe(0);
  expect(w.lines.at(-1)).toContain("could not be reported");
  expect(s.states()).toEqual(["rerun", "green"]);
  expect(s.flaky().map((b) => (b.tests as unknown[]).length)).toEqual([20]);
  // The next tick (a minute later, far inside the interval) sends only the rest.
  expect(await w.tick()).toBe(1);
  expect(s.states()).toEqual(["rerun", "green"]);
  const batches = s.flaky().map((b) => (b.tests as { name: string }[]).map((t) => t.name));
  expect(batches).toEqual([names.slice(0, 20), names.slice(20)]);
  expect(w.lines.at(-1)).toContain("passed on the rerun; flaky: case 00");
  // Then the base is green as usual at the interval, without flaky reports.
  expect(await w.tick(400_000)).toBe(1);
  expect(s.states()).toEqual(["rerun", "green", "green"]);
  expect(s.flaky()).toHaveLength(2);
});

test("c5: the rest of an earlier head's flaky reports is sent after the base moved on", async () => {
  const names = Array.from({ length: 25 }, (_, i) => `case ${String(i).padStart(2, "0")}`);
  redHead(`${names.map((n) => `(fail) ${n} [1.00ms]`).join("\n")}\n`);
  const settle = slowRerun();
  let flakyCalls = 0;
  const s = server((p) => p.endsWith("/ci/flaky") && ++flakyCalls === 2);
  const w = ticker(s);
  await w.tick();
  settle("success");
  expect(await w.tick()).toBe(0);
  expect(s.flaky()).toHaveLength(1);
  // A Ticket lands before the next tick: the base head is a new, green commit.
  const NEXT = "f00d000000000000000000000000000000000003";
  fake.actions.addRun({ sha: NEXT, ref: "main" });
  expect(await w.tick()).toBe(2);
  expect(s.sent.filter((x) => x.path.endsWith("/ci/base")).map((x) => x.body.head_sha)).toEqual([
    HEAD,
    HEAD,
    NEXT,
  ]);
  expect(s.flaky().map((b) => [b.head_sha, (b.tests as unknown[]).length])).toEqual([
    [HEAD, 20],
    [HEAD, 5],
  ]);
  // Nothing is left to send: later intervals report the new head only.
  expect(await w.tick(400_000)).toBe(1);
  expect(s.flaky()).toHaveLength(2);
});

test("settled: the branch runs are read again, so a rerun that passed after the first read is green", async () => {
  const run = redHead();
  const s = server();
  const w = ticker(s);
  // The rerun is asked; GitHub shows the new attempt still failed at first.
  await w.tick();
  expect(fake.actions.reruns).toEqual([run.id]);
  // The branch runs are read with the failure, then the rerun's attempt passes before the commit runs are read.
  fake.hooks.answered = (request) => {
    if (request.includes("branch=main")) Object.assign(run, { conclusion: "success" });
  };
  expect(await w.tick()).toBe(2);
  expect(s.states()).toEqual(["rerun", "green"]);
  expect(s.flaky()).toEqual([{ head_sha: HEAD, tests: [{ name: TEST, check: "unit" }] }]);
  expect(w.lines.some((l) => l.includes("red again"))).toBe(false);
});

test("a stop right after GitHub took the rerun still holds, and asks no second rerun", async () => {
  const run = redHead();
  // GitHub takes the rerun, but its answer is lost (as when the worker stops right then).
  fake.actions.onRerun = (r) => {
    Object.assign(r, { status: "in_progress", conclusion: null });
    throw new Error("connection lost");
  };
  const s = server();
  const w = ticker(s);
  expect(await w.tick()).toBe(0);
  expect(fake.actions.reruns).toEqual([run.id]);
  // The head now shows its rerun running: the hold is reported, nothing is asked again.
  expect(await w.tick()).toBe(1);
  expect(s.states()).toEqual(["rerun"]);
  expect(fake.actions.reruns).toEqual([run.id]);
  Object.assign(run, { status: "completed", conclusion: "success" });
  expect(await w.tick()).toBe(2);
  expect(s.states()).toEqual(["rerun", "green"]);
  expect(s.flaky()).toHaveLength(1);
});
