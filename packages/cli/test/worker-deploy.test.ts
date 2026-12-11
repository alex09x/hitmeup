/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The deploy lane of the worker against the test server, with harmless fake
// commands (the test process's own executable running a small script): it waits
// while Runs are active above the threshold, runs the migrations check, the
// deploy and the liveness check in order and journals `deployed`; a red CI
// refuses; a failing step rolls back and opens one "Fix the deploy" Request; a
// failing migrations check stops before the deploy; an unapproved rule runs
// nothing. The quiet window and the hold are in worker-deploy-quiet.test.ts.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { deploys } from "@hitmeup/client";
import { Stop } from "../src/host-stop.ts";
import { runDeploys } from "../src/worker-deploy.ts";
import { Lanes } from "../src/worker-schedule.ts";
import { agentRun, type Json, type Stand, stand, until } from "./worker-deploy-support.ts";
import { web } from "./worker-team-support.ts";

setDefaultTimeout(120_000);

const steps = (s: string[][]) => s.map((l) => l[0]);

/** The full text of a "Fix the deploy" Request on the project board. */
async function boardText(s: Stand, fix: Json | undefined): Promise<string> {
  const full = (await web(s.h, "GET", `/v1/projects/shop/requests/${String(fix?.code)}`)) as Json;
  return String(full.text);
}

test("c1: a due deploy waits while Runs are above the threshold, then runs the steps in order and journals deployed", async () => {
  const s = await stand();
  await s.rule({ quiet_threshold: 1 });
  await s.approve();
  await s.ci(s.sha, "green");
  const lanes = new Lanes();
  const releases = [agentRun(lanes, "a/build"), agentRun(lanes, "b/review")];
  const done = s.lane(lanes);
  await until("the deploy was claimed", async () => (await s.journal())[0]?.state === "running");
  // Two Runs against a threshold of one: nothing runs, the row is claimed and waits.
  await Bun.sleep(300);
  expect(s.ran()).toEqual([]);
  expect((await s.journal())[0]?.state).toBe("running");
  releases[0]?.();
  const r = await done;
  expect(r.n).toBe(1);
  // In order; the migrations check ran in a checkout of the commit, which is gone.
  const ran = s.ran();
  expect(steps(ran)).toEqual(["migrations", "deploy", "liveness"]);
  for (const l of ran) expect(l.slice(1, 5)).toEqual([s.sha, s.sha, "web", "shop"]);
  expect(ran[0]?.[5]).toBe("files");
  expect(existsSync(ran[0]?.[6] ?? "")).toBe(false);
  const [row, ...rest] = await s.journal();
  expect(rest).toEqual([]);
  expect(row).toMatchObject({ state: "deployed", commit_sha: s.sha, reason: null });
  expect(row?.log).toContain("== migrations_check: ok");
  expect(row?.log).toContain("== deploy: ok\ndeploy done");
  expect(row?.log).toContain("== liveness_check: ok");
  expect(row?.finished_at).not.toBeNull();
  expect(await s.fixes()).toEqual([]);
  releases[1]?.();
  // The commit just deployed is not due again.
  expect((await s.lane()).n).toBe(0);
});

test("c3: a red CI refuses the deploy: no command runs and the journal says why", async () => {
  const s = await stand();
  await s.rule();
  await s.approve();
  await s.ci(s.sha, "green");
  // The row is made while the CI is green; it turns red before the worker claims.
  expect(await deploys.deployJobs(s.client)).toHaveLength(1);
  await s.ci(s.sha, "red");
  const r = await s.lane();
  expect(r.n).toBe(0);
  expect(r.said.join("\n")).toContain("refused");
  expect(s.ran()).toEqual([]);
  const [row] = await s.journal();
  expect(row).toMatchObject({ state: "refused", commit_sha: s.sha });
  expect(row?.reason).toContain("CI is red");
  expect(await s.fixes()).toEqual([]);
});

test("c4: a failing deploy command runs the rollback and reports rolled_back, with one Fix request carrying the log", async () => {
  const s = await stand();
  await s.rule({ migrations: false });
  await s.approve();
  await s.ci("a".repeat(40), "green");
  s.fail("deploy");
  expect((await s.lane()).n).toBe(1);
  expect(steps(s.ran())).toEqual(["deploy", "rollback"]);
  const [row] = await s.journal();
  expect(row).toMatchObject({ state: "rolled_back", commit_sha: "a".repeat(40) });
  expect(row?.reason).toContain("The deploy command failed (exit 3)");
  expect(row?.log).toContain("deploy broke");
  expect(row?.log).toContain("== rollback: ok");
  const [fix, ...more] = await s.fixes();
  expect(more).toEqual([]);
  expect(fix).toMatchObject({ priority: "urgent" });
  expect(await boardText(s, fix)).toContain("deploy broke");
});

test("c4: a failing liveness check runs the rollback and reports rolled_back", async () => {
  const s = await stand();
  await s.rule({ migrations: false });
  await s.approve();
  await s.ci("b".repeat(40), "green");
  s.fail("liveness");
  await s.lane();
  expect(steps(s.ran())).toEqual(["deploy", "liveness", "rollback"]);
  const [row] = await s.journal();
  expect(row).toMatchObject({ state: "rolled_back" });
  expect(row?.reason).toContain("The liveness check failed");
  expect(row?.log).toContain("liveness broke");
  const fixes = await s.fixes();
  expect(fixes).toHaveLength(1);
  expect(await boardText(s, fixes[0])).toContain("liveness broke");
});

test("c4: a failing rollback reports failed, with one Fix request", async () => {
  const s = await stand();
  await s.rule({ migrations: false });
  await s.approve();
  await s.ci("c".repeat(40), "green");
  s.fail("deploy");
  s.fail("rollback");
  await s.lane();
  expect(steps(s.ran())).toEqual(["deploy", "rollback"]);
  const [row] = await s.journal();
  expect(row).toMatchObject({ state: "failed" });
  expect(row?.reason).toContain("The rollback failed too");
  expect(row?.log).toContain("rollback broke");
  const fixes = await s.fixes();
  expect(fixes).toHaveLength(1);
  const text = await boardText(s, fixes[0]);
  expect(text).toContain("deploy broke");
  expect(text).toContain("rollback broke");
});

test("c4: a rule with no rollback command reports failed and says so", async () => {
  const s = await stand();
  await s.rule({ migrations: false, rollback: false });
  await s.approve();
  await s.ci("d".repeat(40), "green");
  s.fail("deploy");
  await s.lane();
  expect(steps(s.ran())).toEqual(["deploy"]);
  const [row] = await s.journal();
  expect(row).toMatchObject({ state: "failed" });
  expect(row?.log).toContain("the rule has no rollback command");
  expect(await s.fixes()).toHaveLength(1);
});

test("c5: a failing migrations check stops before the deploy command runs, then the rollback runs", async () => {
  const s = await stand();
  await s.rule();
  await s.approve();
  await s.ci(s.sha, "green");
  s.fail("migrations");
  expect((await s.lane()).n).toBe(1);
  const ran = s.ran();
  // No deploy, no liveness check; the rollback follows the failed step.
  expect(steps(ran)).toEqual(["migrations", "rollback"]);
  expect(existsSync(ran[0]?.[6] ?? "")).toBe(false);
  const [row] = await s.journal();
  expect(row).toMatchObject({ state: "rolled_back", commit_sha: s.sha });
  expect(row?.reason).toContain("The migrations check failed (exit 3)");
  expect(row?.reason).toContain("The deploy command did not run");
  expect(row?.log).toContain("migrations broke");
  expect(row?.log).toContain("== rollback: ok");
  expect(row?.log).not.toContain("== deploy");
  expect(row?.log).not.toContain("== liveness_check");
  expect(await s.fixes()).toHaveLength(1);
});

test("a failing migrations check with a failing rollback reports failed", async () => {
  const s = await stand();
  await s.rule();
  await s.approve();
  await s.ci(s.sha, "green");
  s.fail("migrations");
  s.fail("rollback");
  expect((await s.lane()).n).toBe(1);
  expect(steps(s.ran())).toEqual(["migrations", "rollback"]);
  const [row] = await s.journal();
  expect(row).toMatchObject({ state: "failed" });
  expect(row?.reason).toContain("The rollback failed too");
});

test("the report goes on a new session: a client whose session ran out still claims and reports", async () => {
  const s = await stand();
  await s.rule({ migrations: false });
  await s.approve();
  await s.ci("9".repeat(40), "green");
  // The pass's client: it lists the deploys, and every later call finds its session expired.
  const stale = s.client.withToken(s.client.token ?? "");
  const real = stale.call.bind(stale) as (...a: unknown[]) => Promise<unknown>;
  let calls = 0;
  (stale as unknown as { call: unknown }).call = (...a: unknown[]) => {
    calls += 1;
    return calls === 1 ? real(...a) : Promise.reject(new Error("the session expired"));
  };
  const said: string[] = [];
  const n = await runDeploys(stale, s.config, new Stop(false), (l) => said.push(l), new Lanes(), {
    pollMs: 10,
  });
  expect(n).toBe(1);
  expect(calls).toBe(1);
  expect((await s.journal())[0]).toMatchObject({ state: "deployed" });
});

test("a rule without a migrations check skips that step and the journal says so", async () => {
  const s = await stand();
  await s.rule({ migrations: false, liveness: false });
  await s.approve();
  await s.ci("e".repeat(40), "green");
  await s.lane();
  expect(steps(s.ran())).toEqual(["deploy"]);
  const [row] = await s.journal();
  expect(row).toMatchObject({ state: "deployed" });
  expect(row?.log).toContain("== migrations_check: skipped\nthe rule has no migrations check");
});

test("c6: the hold flag is cleared after success, after a failure and after a stop during the wait", async () => {
  const s = await stand();
  await s.rule({ migrations: false, quiet_limit_s: 600, quiet_hold_last_s: 600 });
  await s.approve();
  await s.ci("3".repeat(40), "green");
  // A stop during the wait: the hold is on while it waits, off once the lane ends; nothing ran.
  const lanes = new Lanes();
  const release = agentRun(lanes);
  const stop = new Stop(false);
  const waiting = s.lane(lanes, stop);
  await until("the hold is set", () => lanes.holdNew);
  stop.trigger();
  const stopped = await waiting;
  expect(stopped.n).toBe(1);
  expect(lanes.holdNew).toBe(false);
  expect(s.ran()).toEqual([]);
  const [row] = await s.journal();
  expect(row).toMatchObject({ state: "failed" });
  expect(row?.reason).toContain("The worker stopped");
  release();
  // A failure: a new commit whose deploy command fails, started above the threshold: the
  // hold is set during the wait, and the lane clears it after the failing steps.
  await s.ci("f".repeat(40), "green");
  s.fail("deploy");
  const failing = new Lanes();
  const busy = agentRun(failing);
  const failed = s.lane(failing);
  await until("the hold is set", () => failing.holdNew);
  expect(s.ran()).toEqual([]);
  busy();
  const r = await failed;
  expect(r.n).toBe(1);
  expect(failing.holdNew).toBe(false);
  expect(steps(s.ran())).toEqual(["deploy", "rollback"]);
  expect((await s.journal())[0]).toMatchObject({
    state: "rolled_back",
    commit_sha: "f".repeat(40),
  });
  // A success.
  s.fail("deploy", false);
  s.fail("rollback", false);
  await s.ci("1".repeat(40), "green");
  const fine = new Lanes();
  expect((await s.lane(fine)).n).toBe(1);
  expect(fine.holdNew).toBe(false);
  expect((await s.journal())[0]).toMatchObject({ state: "deployed" });
});

test("c7: an unapproved rule runs nothing, is said once, and a changed rule is not run until approved again", async () => {
  const s = await stand();
  await s.rule({ migrations: false });
  await s.ci("2".repeat(40), "green");
  const first = await s.lane();
  const second = await s.lane(first.lanes);
  expect(first.n + second.n).toBe(0);
  expect(s.ran()).toEqual([]);
  const said = [...first.said, ...second.said].filter((l) => l.includes("not approved"));
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("hmu worker trust deploy shop");
  // The deploy is still waiting: nothing claimed it.
  expect((await s.journal())[0]).toMatchObject({ state: "waiting" });
  // Approved: it runs. A changed rule (another argv set) is not run until approved again.
  await s.approve();
  await s.rule({ migrations: false, rollback: false });
  const changed = await s.lane();
  expect(changed.n).toBe(0);
  expect(changed.said.join("\n")).toContain("changed since it was approved");
  expect(s.ran()).toEqual([]);
  await s.approve();
  expect((await s.lane()).n).toBe(1);
  expect(steps(s.ran())).toEqual(["deploy", "liveness"]);
});

test("the worker's pass runs the deploy lane: hmu worker run --once deploys a due commit", async () => {
  const s = await stand();
  await s.rule();
  await s.approve();
  await s.ci(s.sha, "green");
  expect(await s.h.run(["worker", "run", "--once"])).toBe(0);
  expect(steps(s.ran())).toEqual(["migrations", "deploy", "liveness"]);
  expect((await s.journal())[0]).toMatchObject({ state: "deployed", commit_sha: s.sha });
  expect(s.h.out.take()).toContain("ran 1 deploys");
});
