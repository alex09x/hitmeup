/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The CI watcher's one rerun of a red base head, end to end (no Rust
// counterpart): the real test server, the fake GitHub, the machine's watcher
// and the Queue. A red push run has its failed jobs rerun once; while that
// runs, the Queue holds the Ticket of the repository (base_rerun) though the
// base was green. Green after the rerun: the hold is gone, the Ticket lands,
// the failed test has one flaky Request. Red after it: the Queue pauses
// (base_red) and one "fix main" Request says the jobs were rerun. The
// pull_request run of the same commit is named when it passed, and only then.

import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { EXIT_OK } from "../src/index.ts";
import { login } from "../src/worker-auth.ts";
import { ciRepos, watchCi } from "../src/worker-ci.ts";
import { loadMachine } from "../src/worker-state.ts";
import type { FakeGithub } from "./fake-github.ts";
import { fakeGh } from "./fake-github.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { api, setLink } from "./issues-e2e-support.ts";
import { projectId } from "./messaging-support.ts";
import { accepted, GREEN, g, info, queue } from "./queue-green-support.ts";

setDefaultTimeout(180_000);

const TEST = "parses an empty input";
const OLD = "a".repeat(40);
const PR_LINE = "The same commit passed in its pull_request run.";
const PR_SAID = "same commit passed in its pull_request run";
const RERUN_LINE = "The failed jobs were rerun once and failed again.";

/** The Requests of project shop: title and text. */
function requests(h: Harness) {
  const db = getProjectDb(h.srv.state.projects, projectId(h, "shop"));
  const c = new Database(db.path, { readonly: true });
  try {
    return c
      .query<{ title: string; text: string }, []>("SELECT title, text FROM work_requests")
      .all();
  } finally {
    c.close();
  }
}

/**
 * Ticket site#1 accepted with the Queue enrolled, repository web linked to the
 * fake GitHub, the machine enrolled, and its watcher with its own clock: the
 * base was green at an older commit; its head `base` now fails on TEST.
 */
async function stand(pr: boolean) {
  const h = await Harness.start();
  const { fake, head } = await accepted(h);
  await setLink(h, fake, { landing: "pr_green" });
  fake.setRules("main", { contexts: ["build", "lint"], requirePullRequest: true });
  fake.setRuns(head, [...GREEN]);
  await ok(h, ["worker", "enroll", "--name", "mac"]);
  const m = loadMachine(h.configDir());
  if (m === undefined) throw new Error("the machine did not enroll");
  let [c] = await login(m);
  let signedInAt = h.clock.nowMs();
  const config = join(h.dir, "watcher");
  mkdirSync(join(config, "worker"), { recursive: true, mode: 0o700 });
  chmodSync(join(config, "worker"), 0o700);
  const gh = fakeGh(h.dir, "machine-token");
  const env = (n: string) => ({ HMU_GITHUB_API: fake.apiBase, HMU_GH: gh })[n];
  const said: string[] = [];
  let t = 1_700_000_000_000;
  /** One look of the watcher, `ms` after the one before; how many reports it sent. */
  const tick = async (ms = 60_000) => {
    t += ms;
    // Queue lease sleeps advance the test server's clock independently of the
    // watcher. Rotate the session after 13 minutes just as runWorker does.
    if (h.clock.nowMs() - signedInAt >= 13 * 60_000) {
      [c] = await login(m);
      signedInAt = h.clock.nowMs();
    }
    return watchCi(
      c,
      config,
      await ciRepos(c),
      env,
      (l) => said.push(l),
      () => t,
    );
  };
  // The base was green at an older commit.
  const a = fake.actions;
  a.addRun({ sha: OLD, ref: "main" });
  a.branchCommits.set("main", [OLD]);
  expect(await tick()).toBe(1);
  // Its head now fails on TEST in its push run.
  const base = g(h, fake.remote, "rev-parse", "main");
  if (pr) a.addRun({ sha: base, ref: "hitmeup/x", event: "pull_request", name: "pr" });
  const run = a.addRun({
    sha: base,
    ref: "main",
    conclusion: "failure",
    jobs: [
      { id: 8101, name: "build", status: "completed", conclusion: "success", log: "ok\n" },
      {
        id: 8102,
        name: "lint",
        status: "completed",
        conclusion: "failure",
        log: `bun test v1\n(fail) ${TEST} [2.10ms]\n 1 fail\n`,
      },
    ],
  });
  a.branchCommits.set("main", [base, OLD]);
  return { h, fake, base, run, said, tick };
}

/** The rerun stays in progress until `settle`. */
function slowRerun(fake: FakeGithub) {
  let run: { status: string; conclusion: string | null } | undefined;
  fake.actions.onRerun = (r) => {
    run = r;
    Object.assign(r, { status: "in_progress", conclusion: null });
  };
  return (conclusion: "success" | "failure") =>
    Object.assign(run ?? {}, { status: "completed", conclusion });
}

/** The board's CI state of repository web's base. */
const baseCi = async (h: Harness) => {
  const [status, board] = await api(h, "GET", "/board");
  expect(status).toBe(200);
  return (board.base_ci as Record<string, unknown>[]).find((b) => b.repo === "web");
};

const flakyRequests = (h: Harness) => requests(h).filter((r) => r.title.startsWith("Flaky test:"));
const fixMain = (h: Harness) => requests(h).filter((r) => r.title === "fix main");

for (const pr of [true, false]) {
  const with_ = pr ? "with" : "without";

  test(`c2, c4: red push run, one rerun holds the Queue, green on the rerun: admitted, one flaky Request (${with_} a passed pull_request run)`, async () => {
    const { h, fake, base, run, said, tick } = await stand(pr);
    const settle = slowRerun(fake);
    expect(await tick(400_000)).toBe(1);
    expect(fake.actions.reruns).toEqual([run.id]);
    expect(said).toContain(`CI of shop/web: base head ${base} red, failed jobs rerun once`);
    // While the rerun runs: the Ticket waits with base_rerun though the base was green.
    const [st1, out1] = await queue(h, fake);
    expect(st1).toBe(EXIT_OK);
    expect(out1).not.toContain("site#1: done");
    const held = await info(h, "site#1");
    expect([held.state, held.queue]).toEqual(["queue", "base_rerun"]);
    expect(String(held.queue_problem)).toContain(`base head ${base}`);
    // The next look refreshes the hold and asks nothing again.
    expect(await tick()).toBe(1);
    expect(fake.actions.reruns).toEqual([run.id]);
    expect((await info(h, "site#1")).queue).toBe("base_rerun");
    // The rerun passes: green, then the flaky report.
    settle("success");
    expect(await tick()).toBe(2);
    const passed = said.find((l) => l.includes("passed on the rerun")) ?? "";
    expect(passed).toBe(
      `CI of shop/web: base head ${base} passed on the rerun; flaky: ${TEST}${pr ? `; ${PR_SAID}` : ""}`,
    );
    const flaky = flakyRequests(h);
    expect(flaky.map((r) => r.title)).toEqual([`Flaky test: ${TEST}`]);
    expect(flaky[0]?.text.includes(PR_LINE)).toBe(pr);
    expect(fixMain(h)).toEqual([]);
    expect(await baseCi(h)).toMatchObject({ state: "green", head_sha: base, rerunning: null });
    // The hold and the pause are gone: the Queue admits the Ticket and lands it.
    const [st2, out2] = await queue(h, fake);
    expect(st2).toBe(EXIT_OK);
    expect(out2).toContain("site#1: done");
    expect((await info(h, "site#1")).state).toBe("done");
    // Further looks: no second rerun, no second flaky Request.
    await tick(400_000);
    await tick(400_000);
    expect(fake.actions.reruns).toEqual([run.id]);
    expect(flakyRequests(h)).toHaveLength(1);
    fake.stop();
  });

  test(`c3, c4: red push run, rerun, still red: base_red and one fix main Request (${with_} a passed pull_request run)`, async () => {
    const { h, fake, base, run, said, tick } = await stand(pr);
    const settle = slowRerun(fake);
    expect(await tick(400_000)).toBe(1);
    expect(fake.actions.reruns).toEqual([run.id]);
    await queue(h, fake);
    expect((await info(h, "site#1")).queue).toBe("base_rerun");
    expect(fixMain(h)).toEqual([]);
    settle("failure");
    expect(await tick()).toBe(1);
    expect(said.at(-1)).toBe(
      `CI of shop/web: base head ${base} red again after the rerun of the failed jobs${pr ? `; ${PR_SAID}` : ""}`,
    );
    // The Queue is paused by the red base.
    const [st, out] = await queue(h, fake);
    expect(st).toBe(EXIT_OK);
    expect(out).not.toContain("site#1: done");
    expect(await info(h, "site#1")).toMatchObject({ queue: "base_red" });
    const fix = fixMain(h);
    expect(fix).toHaveLength(1);
    expect(fix[0]?.text).toContain(RERUN_LINE);
    expect(fix[0]?.text.includes(PR_LINE)).toBe(pr);
    expect(flakyRequests(h)).toEqual([]);
    expect(await baseCi(h)).toMatchObject({
      state: "red",
      head_sha: base,
      rerun: true,
      pr_passed: pr,
      rerunning: null,
    });
    // A later look reports red again: no second rerun, no second Request.
    await tick(400_000);
    expect(fake.actions.reruns).toEqual([run.id]);
    expect(fixMain(h)).toHaveLength(1);
    fake.stop();
  });
}

test("c5: the base head still running over a commit that is red after its rerun: the Queue claims nothing, the board shows red and paused", async () => {
  const { h, fake, base, run, said, tick } = await stand(false);
  // A newer commit landed and its run is still going: the head has no verdict.
  const RUNNING = "b".repeat(40);
  fake.actions.addRun({ sha: RUNNING, ref: "main", status: "in_progress", conclusion: null });
  fake.actions.branchCommits.set("main", [RUNNING, base, OLD]);
  const settle = slowRerun(fake);
  expect(await tick(400_000)).toBe(1);
  // The failed jobs of the red commit below the head are rerun; the hold is the head's.
  expect(fake.actions.reruns).toEqual([run.id]);
  expect(said).toContain(
    `CI of shop/web: base commit ${base} (head ${RUNNING} has no verdict yet) red, failed jobs rerun once`,
  );
  await queue(h, fake);
  expect((await info(h, "site#1")).queue).toBe("base_rerun");
  expect(await baseCi(h)).toMatchObject({ state: "green", rerunning: RUNNING });
  // The rerun fails while the head still runs: red for the head, and the Queue pauses.
  settle("failure");
  expect(await tick()).toBe(1);
  const [st, out] = await queue(h, fake);
  expect(st).toBe(EXIT_OK);
  expect(out).not.toContain("site#1: done");
  expect(await info(h, "site#1")).toMatchObject({ queue: "base_red" });
  expect(await baseCi(h)).toMatchObject({
    state: "red",
    head_sha: RUNNING,
    first_red_sha: base,
    last_green_sha: OLD,
    rerun: true,
    rerunning: null,
  });
  const fix = fixMain(h);
  expect(fix).toHaveLength(1);
  expect(fix[0]?.text).toContain(RERUN_LINE);
  // A later look reports red again: no second rerun, no second Request.
  await tick(400_000);
  expect(fake.actions.reruns).toEqual([run.id]);
  expect(fixMain(h)).toHaveLength(1);
  fake.stop();
});
