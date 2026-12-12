/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The CI watcher when the base head has no verdict (no Rust counterpart): a
// cancelled or skipped run says nothing for its commit, and while the head is
// running (or has no run, or only cancelled ones) the newest settled commit
// below it decides: green says nothing; red has its failed jobs rerun once
// with the rerun report sent for the head, then red for the head, or green for
// that older commit when the rerun passes. The workflow cancels runs of pull
// requests only.

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@hitmeup/client";
import type { WorkflowRun } from "../src/github-actions.ts";
import { type CiRepo, watchCi } from "../src/worker-ci.ts";
import { verdictOf } from "../src/worker-ci-verdict.ts";
import { type FakeGithub, fakeGh, startFakeGithub } from "./fake-github.ts";
import type { FakeWorkflowRun } from "./fake-github-actions.ts";

let fake: FakeGithub;
let dir: string;
let config: string;
let gh: string;
const env = (n: string) => ({ HMU_GITHUB_API: fake.apiBase, HMU_GH: gh })[n];

beforeAll(() => {
  fake = startFakeGithub();
  dir = mkdtempSync(join(tmpdir(), "worker-ci-older-"));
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
  a.logFailures.clear();
  a.branchCommits.clear();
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
  const bases = () => sent.filter((x) => x.path.endsWith("/ci/base"));
  const states = () => bases().map((x) => x.body.state);
  const flaky = () => sent.filter((x) => x.path.endsWith("/ci/flaky")).map((x) => x.body);
  return { client, sent, states, bases, flaky };
}

const repo: CiRepo = {
  project: "shop",
  project_id: "id-shop",
  repo: "web",
  github: "https://github.com/acme/widgets",
  branch: "main",
  ci_watch_interval_s: 300,
};

const GOOD = "g00d0000000000000000000000000000000000001";
const RED = "bad0000000000000000000000000000000000002";
const CANC = "ca2c0000000000000000000000000000000000003";
const HEAD = "4ead0000000000000000000000000000000000004";
const TEST = "parses an empty input";

/** The commits as the branch lists them: the head first. */
const commits = (...shas: string[]) => fake.actions.branchCommits.set("main", shas);

/** A settled green commit. */
const green = (sha: string) => fake.actions.addRun({ sha, ref: "main" });

/** A commit whose push run failed on TEST. */
const failed = (sha: string): FakeWorkflowRun =>
  fake.actions.addRun({
    sha,
    ref: "main",
    conclusion: "failure",
    jobs: [
      { id: 901, name: "lint", status: "completed", conclusion: "success", log: "fine" },
      {
        id: 902,
        name: "unit",
        status: "completed",
        conclusion: "failure",
        log: `bun test v1\n(fail) ${TEST} [2.10ms]\n 1 fail\n`,
      },
    ],
  });

/** A run that is still going. */
const running = (sha: string) =>
  fake.actions.addRun({ sha, ref: "main", status: "in_progress", conclusion: null });

/** A run that was cancelled by a newer one. */
const cancelled = (sha: string, conclusion = "cancelled") =>
  fake.actions.addRun({ sha, ref: "main", conclusion });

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

const ticker = (s: { client: Client }, lines: string[] = []) => {
  let t = 1_000_000;
  return {
    lines,
    tick: (ms = 60_000) => {
      t += ms;
      return watchCi(
        s.client,
        config,
        [repo],
        env,
        (l) => lines.push(l),
        () => t,
      );
    },
  };
};

/** Run objects as the verdict reads them (the fake's runs have the same fields). */
const asRuns = (): WorkflowRun[] =>
  fake.actions.runs
    .map(
      (r): WorkflowRun => ({
        id: r.id,
        name: r.name,
        workflowId: r.workflowId,
        headSha: r.sha,
        ref: r.ref,
        status: r.status,
        conclusion: r.conclusion,
        url: "",
        event: r.event,
        createdAt: "",
        attempt: r.attempt,
      }),
    )
    .reverse();

test("c1: a running head over a cancelled and a failed commit holds for the head, then reports red for the head", async () => {
  green(GOOD);
  const bad = failed(RED);
  cancelled(CANC);
  running(HEAD);
  commits(HEAD, CANC, RED, GOOD);
  const settle = slowRerun();
  const s = server();
  const w = ticker(s);
  expect(await w.tick()).toBe(1);
  // The failed jobs of the red commit are rerun, once; the hold is reported for the head.
  expect(fake.actions.reruns).toEqual([bad.id]);
  expect(s.bases()[0]?.body).toEqual({ branch: "main", state: "rerun", head_sha: HEAD });
  expect(w.lines).toEqual([
    `CI of shop/web: base commit ${RED} (head ${HEAD} has no verdict yet) red, failed jobs rerun once`,
  ]);
  // The record is the red commit's, not the head's.
  expect(readdirSync(join(config, "worker")).filter((f) => f.startsWith("green-rerun-"))).toEqual([
    `green-rerun-${RED}.json`,
  ]);
  // Each look refreshes the hold and asks nothing again, also after a restart.
  expect(await w.tick()).toBe(1);
  expect(await ticker(s).tick(400_000)).toBe(1);
  expect(fake.actions.reruns).toEqual([bad.id]);
  expect(s.states()).toEqual(["rerun", "rerun", "rerun"]);
  // It fails again while the head still runs: red for the head.
  settle("failure");
  expect(await w.tick()).toBe(1);
  expect(s.states().at(-1)).toBe("red");
  const body = s.bases().at(-1)?.body ?? {};
  expect(body).toMatchObject({
    branch: "main",
    state: "red",
    head_sha: HEAD,
    first_red_sha: RED,
    last_green_sha: GOOD,
    rerun: true,
  });
  expect(body.pr_passed).toBeUndefined();
  expect(String(body.excerpt)).toContain(TEST);
  expect(w.lines.at(-1)).toBe(
    `CI of shop/web: base commit ${RED} (head ${HEAD} has no verdict yet) red again after the rerun of the failed jobs`,
  );
  // A later interval reports red again, with the mark, and asks no second rerun.
  expect(await w.tick(400_000)).toBe(1);
  expect(s.bases().at(-1)?.body).toMatchObject({ state: "red", head_sha: HEAD, rerun: true });
  expect(fake.actions.reruns).toEqual([bad.id]);
  expect(s.flaky()).toEqual([]);
});

test("c1: a head without any run, or with only cancelled runs, is decided by the red commit below", async () => {
  green(GOOD);
  failed(RED);
  cancelled(HEAD);
  commits(HEAD, RED, GOOD);
  const s = server();
  const w = ticker(s);
  expect(await w.tick()).toBe(1);
  expect(s.bases()[0]?.body).toEqual({ branch: "main", state: "rerun", head_sha: HEAD });
  // The rerun fails at once (the fake keeps the failure).
  expect(await w.tick()).toBe(1);
  expect(s.bases().at(-1)?.body).toMatchObject({
    state: "red",
    head_sha: HEAD,
    first_red_sha: RED,
    last_green_sha: GOOD,
    rerun: true,
  });
  expect(fake.actions.reruns).toHaveLength(1);
});

test("c2: the rerun of the red commit passes while the head still runs: green for that commit, no red", async () => {
  green(GOOD);
  const bad = failed(RED);
  running(HEAD);
  commits(HEAD, RED, GOOD);
  const settle = slowRerun();
  const s = server();
  const w = ticker(s);
  expect(await w.tick()).toBe(1);
  settle("success");
  expect(await w.tick()).toBe(2);
  expect(s.states()).toEqual(["rerun", "green"]);
  expect(s.bases()[1]?.body).toEqual({ branch: "main", state: "green", head_sha: RED });
  // Its tests that failed first are reported flaky, as after a head rerun.
  expect(s.flaky()).toEqual([{ head_sha: RED, tests: [{ name: TEST, check: "unit" }] }]);
  expect(w.lines.at(-1)).toBe(
    `CI of shop/web: base head ${RED} passed on the rerun; flaky: ${TEST}`,
  );
  // The base waits for the head's own verdict: nothing more is said, nothing is rerun again.
  expect(await w.tick(400_000)).toBe(0);
  expect(await w.tick(400_000)).toBe(0);
  expect(s.states()).toEqual(["rerun", "green"]);
  expect(s.flaky()).toHaveLength(1);
  expect(fake.actions.reruns).toEqual([bad.id]);
  // The head settles: its own verdict is reported.
  Object.assign(fake.actions.runs.at(-1) ?? {}, { status: "completed", conclusion: "success" });
  expect(await w.tick(400_000)).toBe(1);
  expect(s.bases().at(-1)?.body).toEqual({ branch: "main", state: "green", head_sha: HEAD });
});

test("c2: the head settles while the older rerun still runs: the head's verdict is used", async () => {
  green(GOOD);
  failed(RED);
  const head = running(HEAD);
  commits(HEAD, RED, GOOD);
  slowRerun();
  const s = server();
  const w = ticker(s);
  expect(await w.tick()).toBe(1);
  Object.assign(head, { status: "completed", conclusion: "success" });
  expect(await w.tick()).toBe(1);
  expect(s.bases().at(-1)?.body).toEqual({ branch: "main", state: "green", head_sha: HEAD });
  expect(s.states()).toEqual(["rerun", "green"]);
});

for (const outcome of ["success", "failure"] as const) {
  test(`the head settles ${outcome} between reads as the older rerun fails`, async () => {
    green(GOOD);
    const bad = failed(RED);
    const head = running(HEAD);
    head.jobs = bad.jobs;
    commits(HEAD, RED, GOOD);
    const settle = slowRerun();
    const s = server();
    const w = ticker(s);
    expect(await w.tick()).toBe(1);
    settle("failure");
    let reads = 0;
    Object.defineProperty(head, "status", {
      configurable: true,
      get() {
        if (++reads === 2) head.conclusion = outcome;
        return reads >= 2 ? "completed" : "in_progress";
      },
      set() {},
    });
    expect(await w.tick()).toBe(1);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(s.bases().at(-1)?.body).toEqual({
      branch: "main",
      state: outcome === "success" ? "green" : "rerun",
      head_sha: HEAD,
    });
    expect(s.flaky()).toEqual([]);
    expect(fake.actions.reruns).toEqual(outcome === "success" ? [bad.id] : [bad.id, head.id]);
  });
}

test("c3: a cancelled or skipped run is neither a green head nor the last green commit", async () => {
  green(GOOD);
  cancelled(HEAD);
  commits(HEAD, GOOD);
  const s = server();
  const w = ticker(s);
  // The cancelled head says nothing; the green commit below says nothing either.
  expect(await w.tick()).toBe(0);
  expect(s.sent).toEqual([]);
  // A red head: the cancelled and the skipped commits are not the last green; the older green is.
  fake.actions.runs.length = 0;
  green(GOOD);
  cancelled(CANC);
  cancelled(RED, "skipped");
  failed(HEAD);
  commits(HEAD, RED, CANC, GOOD);
  expect(await w.tick()).toBe(1);
  expect(await w.tick()).toBe(1);
  expect(s.states()).toEqual(["rerun", "red"]);
  expect(s.bases().at(-1)?.body).toMatchObject({
    head_sha: HEAD,
    first_red_sha: HEAD,
    last_green_sha: GOOD,
  });
});

test("c3: the verdict of the runs leaves cancelled and skipped runs out", () => {
  green(GOOD);
  cancelled(CANC);
  expect(verdictOf(asRuns(), [CANC, GOOD])).toBeUndefined();
  fake.actions.runs.length = 0;
  green(GOOD);
  cancelled(CANC, "skipped");
  failed(HEAD);
  expect(verdictOf(asRuns(), [HEAD, CANC, GOOD])).toMatchObject({
    state: "red",
    head: HEAD,
    commit: HEAD,
    firstRed: HEAD,
    lastGreen: GOOD,
  });
});

test("c4: a running head over a green settled commit reports nothing, as before", async () => {
  green(GOOD);
  green(RED);
  running(CANC);
  running(HEAD);
  commits(HEAD, CANC, RED, GOOD);
  const s = server();
  const w = ticker(s);
  expect(await w.tick()).toBe(0);
  expect(await w.tick(400_000)).toBe(0);
  expect(s.sent).toEqual([]);
  expect(fake.actions.reruns).toEqual([]);
});

test("a red commit that was rerun and failed is not rerun again when a newer head runs over it", async () => {
  green(GOOD);
  const bad = failed(RED);
  running(CANC);
  commits(CANC, RED, GOOD);
  const s = server();
  const w = ticker(s);
  await w.tick();
  await w.tick();
  expect(s.states()).toEqual(["rerun", "red"]);
  // A newer commit lands (the fix main Ticket) and runs: red is reported for it, no second rerun.
  running(HEAD);
  commits(HEAD, CANC, RED, GOOD);
  expect(await w.tick(400_000)).toBe(1);
  expect(s.bases().at(-1)?.body).toMatchObject({
    state: "red",
    head_sha: HEAD,
    first_red_sha: RED,
    rerun: true,
  });
  expect(fake.actions.reruns).toEqual([bad.id]);
});

test("c6: the ci workflow cancels in-progress runs only for pull requests", async () => {
  const text = await Bun.file(join(import.meta.dir, "../../../.github/workflows/ci.yml")).text();
  const cancel = text.match(/^\s*cancel-in-progress:\s*(.+)$/m)?.[1];
  // A workflow expression, written with its opening braces escaped.
  const expr = (e: string) => `\${{ ${e} }}`;
  expect(cancel).toBe(expr("github.event_name == 'pull_request'"));
  expect(text).not.toMatch(/cancel-in-progress:\s*true/);
  // A push run has a group of its own, so a newer push neither cancels nor replaces it.
  expect(text).toContain(
    `group: ci-${expr("github.event_name == 'pull_request' && github.ref || github.run_id")}`,
  );
});
