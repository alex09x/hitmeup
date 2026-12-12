/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue's lane during `hmu worker drain --full` (worker-full-drain.ts),
// run as the worker runs it (worker-lane-drain.ts): during the wait a pass
// takes a ready candidate with a plain claim and lands it; a pass still
// running when the limit comes (a fake clock) is stopped with its claim and
// recovery ref left, and the next worker replays the claim and lands the
// candidate once.

import { afterAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Env } from "../src/env.ts";
import { Stop } from "../src/host-stop.ts";
import { beginFullWait } from "../src/worker-full-drain.ts";
import { spawnRoleLane } from "../src/worker-lane-drain.ts";
import { Lanes } from "../src/worker-lane-set.ts";
import { inLane } from "../src/worker-lanes.ts";
import { actions, device, fakeQueue, TICKET } from "./queue-preserve-support.ts";

const f = fakeQueue();
afterAll(() => f.stop());

const KEY = "shop/lander\u00000";
const recovery = `refs/heads/hmu/queue/${TICKET}/`;

/**
 * A worker in a `--full` drain's wait for a build Run in flight, on a clock the
 * test moves; its lanes and its check. With no long lane the wait is over at
 * once, and the Queue claims nothing.
 */
function waitingWorker(env: Env) {
  const clock = { t: 1_000_000 };
  const said: string[] = [];
  const wenv: Env = { ...env, now: () => clock.t, out: (s) => said.push(s) };
  const stop = new Stop(false);
  const lanes = new Lanes();
  lanes.roles.set("shop/lander", "queue");
  lanes.roles.set("shop/builder", "build");
  lanes.busy.set("shop/builder\u00000", "*");
  const check = beginFullWait(wenv, stop, lanes);
  return { clock, said, stop, lanes, check };
}

/** The Queue role's lane 0 in `w`'s lanes: what its own Stop was. */
function queueLane(q: Awaited<ReturnType<typeof device>>, w: ReturnType<typeof waitingWorker>) {
  const seen: { stop?: Stop } = {};
  spawnRoleLane(q.env, w.lanes, w.stop, KEY, "queue", undefined, (own) => {
    seen.stop = own;
    return inLane({ lane: 0, named: (id) => w.lanes.name(KEY, id) }, () => q.pass(own));
  });
  return seen;
}

test("c6: a Queue pass during a --full wait takes a ready candidate with a plain claim and lands it", async () => {
  const q = await device(f);
  f.steps.length = 0;
  let staged = "";
  f.onStep = (a) => {
    // The head the prepared landing names, as the server heard of it in the intent.
    if (a === "observed") staged = String(f.entry?.head);
  };
  const claimsBefore = f.claims;
  const w = waitingWorker(q.env);
  // No claim was made before: a drained Queue would take nothing new (it only replays).
  expect(existsSync(join(q.state, "claim.json"))).toBe(false);
  const seen = queueLane(q, w);
  await w.lanes.settleAll();
  // The Queue's lane did not follow the hold: not drained, so its claim was a plain one.
  expect(seen.stop?.isDraining).toBe(false);
  expect(seen.stop?.claimsNothing).toBe(false);
  expect(f.claims).toBe(claimsBefore + 1);
  expect(actions(f)).toEqual(["intent", "observed"]);
  // Landed: the base is the landing commit, made on top of the old base.
  expect(staged).not.toBe("");
  expect(await q.remote(["rev-parse", "refs/heads/main"])).toBe(staged);
  expect(await q.remote(["rev-list", `${q.old}..refs/heads/main`])).toBe(staged);
  // Nothing was handed over or stopped, and the wait goes on: the Queue is short work.
  expect(w.lanes.runs).toEqual([]);
  expect(w.stop.isDraining).toBe(false);
}, 60_000);

test("c15: a Queue pass still running at the limit is stopped, and a new worker replays its claim and lands the candidate once", async () => {
  const q = await device(f);
  f.steps.length = 0;
  f.keys.length = 0;
  const w = waitingWorker(q.env);
  // The limit comes once the merge is prepared and the server heard of it.
  f.onStep = (a) => {
    if (a !== "intent") return;
    w.clock.t += 10 * 60_000;
    w.check();
  };
  queueLane(q, w);
  await w.lanes.settleAll();
  expect(w.stop.isDraining).toBe(true);
  expect(w.said.filter((l) => l.startsWith("drain limit reached"))).toHaveLength(1);
  expect(q.out.join("")).toContain("stopped: the Queue's claim is kept");
  // The claim stays, to be replayed, with the recovery ref of the prepared merge; no end.
  expect(existsSync(join(q.state, "claim.json"))).toBe(true);
  const key1 = JSON.parse(readFileSync(join(q.state, "claim.json"), "utf8")) as { key: string };
  const staged = String(f.entry?.head);
  expect(await q.remote(["for-each-ref", "--format=%(refname)", recovery])).toBe(
    `${recovery}${staged}`,
  );
  expect(actions(f)).toEqual(["intent"]);
  expect(await q.remote(["rev-parse", "refs/heads/main"])).toBe(q.old);
  expect(w.lanes.runs).toEqual([
    { outcome: "stopped", id: TICKET, role: "queue", address: "shop/lander" },
  ]);

  // The new worker's pass replays the claim (its key) and lands the candidate once.
  f.onStep = () => {};
  await q.pass(new Stop(false));
  expect(f.keys[1]).toBe(key1.key);
  expect(f.keys[0]).toBe(key1.key);
  expect(actions(f)).toEqual(["intent", "observed"]);
  expect(await q.remote(["rev-parse", "refs/heads/main"])).toBe(staged);
  expect(await q.remote(["rev-list", `${q.old}..refs/heads/main`])).toBe(staged);
  await q.pass(new Stop(false));
  expect(actions(f)).toEqual(["intent", "observed"]);
}, 60_000);
