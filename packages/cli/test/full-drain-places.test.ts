/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A long Run (or coordinator job) the wait of `hmu worker drain --full` met
// before its agent started, in a worker lane (worker-lane-drain.ts) beside a
// build lane whose agent runs: its lane goes on while it keeps the claim
// renewed (runner-hold.ts), but it is settled: it takes no agent place, so a
// review or the Queue can use it, and the wait does not wait for it. When the
// worker drains, the lane ends.

import { afterEach, expect, test } from "bun:test";
import type { Env } from "../src/env.ts";
import { Stop } from "../src/host-stop.ts";
import { spawnRoleLane } from "../src/worker-lane-drain.ts";
import { Lanes } from "../src/worker-lane-set.ts";
import { inLane } from "../src/worker-lanes.ts";
import { type Answer, type Json, LEASE, lane, REQUEST } from "./full-drain-support.ts";
import { killAll, machine, program, starts, until } from "./runner-plan-recover-support.ts";

afterEach(killAll);

const env = (out: string[]): Env => ({
  configDir: "/nonexistent",
  out: (t) => out.push(t),
  err: (t) => out.push(t),
  write: () => {},
  var: () => undefined,
  openUrl: () => false,
  sleep: (ms) => Bun.sleep(Math.min(ms, 20)),
  hostname: "box",
  prompt: () => undefined,
  now: () => Date.now(),
});

/** The long work: the role whose lane claims it, the claim path, the answer. */
const LONG = [
  {
    what: "build Run",
    role: "build",
    path: "/runs/claim",
    handoff: {
      run: { id: "01HPLACEBUILDRUNPLACEBUIL", fence: 2, purpose: "build", ...LEASE },
      ticket: { name: "web#3", title: "Write the team page", criteria: [], profile: "web" },
      request: REQUEST,
    },
  },
  {
    what: "coordinator job",
    role: "shape",
    path: "/ask-jobs/claim",
    handoff: {
      job: { link: "L", ask: "A", message: "M1", fence: 1, lease_ms: 600_000 },
      question: { text: "Which API?", author: "planner", author_project: "other" },
      ticket: { name: "web#1", title: "API", text: "x", criteria: [] },
      request: { code: "web", title: "Site", text: "a site" },
      thread: [],
    },
  },
];

/** A server that answers the first claim on `path` with `handoff` once `answered` resolves; no other work. */
function lateAnswer(path: string, handoff: Json, answered: Promise<void>): Answer {
  let given = false;
  return async (_method, p) => {
    if (p.includes(path) && !given) {
      given = true;
      await answered;
      return handoff;
    }
    if (p.includes("/ask-jobs/claim")) return { job: null };
    if (p.includes("/claim")) return { run: null };
    return {};
  };
}

for (const w of LONG) {
  test(`a ${w.what} kept by a --full wait before its agent started takes no agent place and is not waited for`, async () => {
    const m = machine();
    program(m, "long", "touch started");
    const out: string[] = [];
    const worker = new Stop(false);
    const lanes = new Lanes();
    const [building, keeping] = ["shop/builder\u00000", `shop/${w.role}-hold\u00000`];
    lanes.roles.set("shop/builder", "build");
    lanes.roles.set(`shop/${w.role}-hold`, w.role);
    // A build lane whose agent runs until the worker drains (it is handed over then).
    spawnRoleLane(env(out), lanes, worker, building, "build", "*", async (own) => {
      await own.handingOver();
    });
    let open = () => {};
    const answered = new Promise<void>((r) => {
      open = r;
    });
    let claimed = false;
    const answer = lateAnswer(w.path, w.handoff, answered);
    spawnRoleLane(env(out), lanes, worker, keeping, w.role, "*", async (own, drained) => {
      const l = lane(m, w.role, own, undefined, {
        own: true,
        answer: async (method, path) => {
          if (path.includes(w.path)) claimed = true;
          return answer(method, path);
        },
      });
      try {
        await inLane({ lane: 0, drained }, () => l.pass());
      } finally {
        l.close();
      }
    });
    await until(() => claimed);
    expect(lanes.agentPlaces()).toBe(2);
    expect(lanes.longLanes().sort()).toEqual([building, keeping].sort());
    // The wait: the answer comes, no agent starts, the lane goes on keeping the claim.
    worker.hold();
    open();
    await until(() => lanes.runs.length === 1);
    expect(lanes.runs[0]?.outcome).toBe("preserved");
    expect(lanes.busy.has(keeping)).toBe(true);
    expect(lanes.agentLanes()).toBe(2);
    // It takes no agent place, and only the build is waited for.
    expect(lanes.agentPlaces()).toBe(1);
    expect(lanes.longLanes()).toEqual([building]);
    expect(starts(m)).toEqual([]);
    // The wait is over: the worker drains, both lanes end, nothing is left marked.
    worker.drain();
    await lanes.settleAll();
    expect(lanes.busy.size).toBe(0);
    expect(lanes.settled.size).toBe(0);
    expect(starts(m)).toEqual([]);
  });
}
