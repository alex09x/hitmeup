/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The claim mode of a review lane during `hmu worker drain --full`'s wait,
// through the worker's own scheduler and supervisor (worker-schedule.ts,
// worker-supervisor.ts, worker-claim-mode.ts): a Ticket review's claim gets
// no answer (the server cannot be reached), so the review lane keeps it and
// the scheduler starts the lane again in recovery mode (`replay_only` claims).
//
// - Admission: while the wait lasts and the machine is blocked (no space), no
//   lane of the role claims a plain claim: the lane only replays the claim it
//   made. Once the block is gone the replay is a plain claim and the review's
//   verdict is sent.
// - Sign-in: a recovery lane that signs in while the wait begins claims in
//   the mode of its claim (plain), not of its start (`replay_only`).

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Harness } from "./harness.ts";
import { endsOf } from "./runner-resume-support.ts";
import { agent, configureSalvage } from "./runner-support.ts";
import { sniffer } from "./sniffer-support.ts";
import {
  accept,
  drafted,
  type Json,
  linesOf,
  pointWorker,
  requestDrain,
  until,
  worker,
} from "./worker-drain-support.ts";
import { setup, team, total } from "./worker-team-support.ts";

setDefaultTimeout(400_000);

const pids: number[] = [];
afterEach(() => {
  for (const p of pids.splice(0)) {
    try {
      process.kill(p, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
});

/** The agents: the first build ends when `fast-go` is there, the next when `go` is; a review does its work at once. */
function agents(h: Harness): void {
  const d = h.dir;
  agent(
    d,
    "build",
    [
      `if [ -n "$HMU_PLAN_REVIEW_RESULT" ]; then printf 'worker acceptance\\n' > delivered.txt; exit 0; fi`,
      `echo start >> '${d}/builds.log'`,
      `if mkdir '${d}/first-build' 2>/dev/null; then n=1; else n=2; fi`,
      `echo $$ > '${d}/build-'$n'.pid'`,
      `gate='${d}/go'; [ "$n" = 1 ] && gate='${d}/fast-go'`,
      "i=0",
      `while [ ! -f "$gate" ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done`,
      "printf 'worker acceptance\\n' > delivered.txt",
    ].join("\n"),
  );
  agent(
    d,
    "review",
    [
      `echo start >> '${d}/reviews.log'`,
      `printf '%s' '{"criteria":[{"id":"c1","outcome":"met"}]}' > "$HMU_RUN_VERDICT"`,
    ].join("\n"),
  );
}

/** The Run claims (`/runs/claim`, builds and Ticket reviews) among the requests, with their time order kept. */
const runClaims = (lines: string[]) =>
  lines.filter((l) => /^POST \S*\/runs\/claim\S* HTTP\//.test(l));

const replays = (lines: string[]) => lines.filter((l) => l.includes("replay_only"));
const plain = (lines: string[]) => lines.filter((l) => !l.includes("replay_only"));

/**
 * A worker with two builds running (the first one's Ticket waits for review once
 * `fast-go` is there), over a sniffer; the server cannot be reached for a Run claim, and
 * the worker has made recovery replays of the review's claim.
 */
async function replaying() {
  const h = await Harness.start();
  const origin = await setup(h, { stream: true });
  await team(h, "shop", origin, true);
  await total(h, 3);
  const revs = { zero: await drafted(h, "zero"), one: await drafted(h, "one") };
  agents(h);
  await accept(h, "zero", revs.zero);
  await accept(h, "one", revs.one);
  const s = sniffer(h.srv.url);
  const server = pointWorker(h, s.url);
  const w = worker(h);
  await until("both builds", () => linesOf(join(h.dir, "builds.log")).length === 2, 120_000);
  await until("their pids", () => existsSync(join(h.dir, "build-2.pid")));
  for (const n of [1, 2]) pids.push(Number(readFileSync(join(h.dir, `build-${n}.pid`), "utf8")));
  s.cut("/runs/claim");
  writeFileSync(join(h.dir, "fast-go"), "");
  await until(
    "a recovery replay of the review claim",
    () => replays(runClaims(s.since(0))).length > 0,
    120_000,
  );
  const stop = async () => {
    s.cut(undefined);
    s.release();
    writeFileSync(join(h.dir, "fast-go"), "");
    writeFileSync(join(h.dir, "go"), "");
    w.stop.trigger();
    await w.done.catch(() => {});
    pointWorker(h, server);
    s.stop();
  };
  return { h, s, w, stop };
}

test("c1: during a --full wait a blocked machine lets a review lane only replay its claim; the block gone, the replay is plain and the verdict is sent", async () => {
  const { h, s, w, stop } = await replaying();
  try {
    // The shared salvage fixture disables the floor. Enable it for this scenario.
    configureSalvage(h.configDir(), { free_space_floor_gb: 1 });
    h.vars.HMU_WORKER_FREE_BYTES = "1000";
    await until("the worker to observe the disk floor", () => w.said().includes("GB free"), 10000);
    requestDrain(h, true);
    await until("the wait", () => w.said().includes("draining (--full):"), 10_000);
    const held = Date.now();
    await until(
      "replays during the wait",
      () => replays(runClaims(s.since(held))).length >= 2,
      120_000,
    );
    // The machine is blocked: no plain claim of the role went in all that time.
    await Bun.sleep(2000);
    expect(plain(runClaims(s.since(held)))).toEqual([]);
    // The block is gone: a new line would be admitted, the replay is a plain claim.
    delete h.vars.HMU_WORKER_FREE_BYTES;
    const lifted = Date.now();
    await until(
      "a plain replay once admitted",
      () => plain(runClaims(s.since(lifted))).length > 0,
      120_000,
    );
    s.cut(undefined);
    const reviewEnds = () =>
      endsOf(s.requests()).filter(([p, b]) => p.includes("/runs/") && b.review !== undefined);
    await until("the review's verdict", () => reviewEnds().length > 0, 120_000);
    const [, verdict] = reviewEnds()[0] as [string, Json];
    expect(JSON.stringify(verdict.review)).toContain('"met"');
    expect(linesOf(join(h.dir, "reviews.log"))).toEqual(["start"]);
  } finally {
    await stop();
  }
});

test("c2: a recovery lane checking its enrollment when the wait begins makes a plain claim", async () => {
  const { h, s, w, stop } = await replaying();
  try {
    // A recovery lane reuses its session. Enrollment is checked on every pass,
    // before the lane reads the claim mode, even without a fresh sign-in.
    s.hold("/runners HTTP");
    await until("a recovery lane checking enrollment", () => s.holding(), 15000);
    requestDrain(h, true);
    await until("the wait", () => w.said().includes("draining (--full):"), 10_000);
    const at = Date.now();
    s.release();
    await until("a claim after the sign-in", () => runClaims(s.since(at)).length > 0, 120_000);
    await Bun.sleep(1500);
    const after = runClaims(s.since(at));
    expect(plain(after).length).toBeGreaterThan(0);
    expect(replays(after)).toEqual([]);
  } finally {
    await stop();
  }
});
