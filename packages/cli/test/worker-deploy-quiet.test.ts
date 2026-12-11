/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The quiet window of the deploy lane against the test server, on a clock the
// test moves: with Runs that never end, the deploy goes ahead at the limit
// (the Runs are not stopped), and new Runs are held only during the last
// `quiet_hold_last_s` before it, not before.

import { expect, setDefaultTimeout, test } from "bun:test";
import { Lanes } from "../src/worker-schedule.ts";
import { agentRun, fakeClock, stand } from "./worker-deploy-support.ts";

setDefaultTimeout(120_000);

test("c2: with Runs still active the deploy goes ahead at the limit, and new Runs are held only in the last quiet_hold_last_s", async () => {
  const s = await stand();
  await s.rule({ migrations: false, quiet_limit_s: 100, quiet_hold_last_s: 30 });
  await s.approve();
  await s.ci("4".repeat(40), "green");
  const lanes = new Lanes();
  const release = agentRun(lanes);
  const seen: [number, boolean][] = [];
  const clock = fakeClock((elapsed) => seen.push([elapsed, lanes.holdNew]));
  const r = await s.lane(lanes, undefined, { ...clock, pollMs: 10_000 });
  expect(r.n).toBe(1);
  // Each look during the wait: the hold is off until 70 s, on from then to the limit.
  expect(seen.length).toBeGreaterThan(3);
  for (const [elapsed, held] of seen) expect([elapsed, held]).toEqual([elapsed, elapsed >= 70_000]);
  expect(seen.some(([, held]) => held)).toBe(true);
  expect(seen.some(([, held]) => !held)).toBe(true);
  // The look at the start of the hold is exact, and the last look is before the limit.
  expect(seen.some(([elapsed]) => elapsed === 70_000)).toBe(true);
  expect(Math.max(...seen.map(([elapsed]) => elapsed))).toBeLessThan(100_000);
  // The deploy ran with the Run still going; the hold is gone with the lane.
  expect(s.ran().map((l) => l[0])).toEqual(["deploy", "liveness"]);
  expect(lanes.agentLanes()).toBe(1);
  expect(lanes.holdNew).toBe(false);
  expect(r.said.join("\n")).toContain("reached its limit");
  expect((await s.journal())[0]).toMatchObject({ state: "deployed" });
  release();
});

test("c2: without a hold window the Runs are never held, and the deploy still goes ahead at the limit", async () => {
  const s = await stand();
  await s.rule({ migrations: false, liveness: false, quiet_limit_s: 20, quiet_hold_last_s: 0 });
  await s.approve();
  await s.ci("5".repeat(40), "green");
  const lanes = new Lanes();
  const release = agentRun(lanes);
  const seen: boolean[] = [];
  const clock = fakeClock(() => seen.push(lanes.holdNew));
  const r = await s.lane(lanes, undefined, { ...clock, pollMs: 5_000 });
  expect(r.n).toBe(1);
  expect(seen.length).toBeGreaterThan(2);
  expect(seen.every((held) => !held)).toBe(true);
  expect(s.ran().map((l) => l[0])).toEqual(["deploy"]);
  release();
});

test("the deploy goes ahead as soon as the Runs fall to the threshold, before the limit", async () => {
  const s = await stand();
  await s.rule({
    migrations: false,
    quiet_threshold: 1,
    quiet_limit_s: 1000,
    quiet_hold_last_s: 10,
  });
  await s.approve();
  await s.ci("6".repeat(40), "green");
  const lanes = new Lanes();
  const release = [agentRun(lanes, "a/build"), agentRun(lanes, "b/build")];
  let looks = 0;
  const clock = fakeClock(() => {
    looks += 1;
    // The second look: one Run ends, so the count falls to the threshold.
    if (looks === 2) release[0]?.();
  });
  const r = await s.lane(lanes, undefined, { ...clock, pollMs: 100 });
  expect(r.n).toBe(1);
  expect(looks).toBeLessThan(6);
  expect(r.said.join("\n")).not.toContain("reached its limit");
  expect(s.ran().map((l) => l[0])).toEqual(["deploy", "liveness"]);
  release[1]?.();
});
