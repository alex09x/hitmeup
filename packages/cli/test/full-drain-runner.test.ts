/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Runners of a worker's lanes during the wait of `hmu worker drain
// --full` (the worker's Stop held, worker-full-drain.ts), over a fake server
// that records every call: a reviewer's lane claims a plan review and a
// question review with a plain claim and finishes them, and replays a review
// claim made before the request; the build and shape lanes (build, shape,
// lead, coordinator) make no claim call of any kind, not even a replay, and
// start no agent. Once the limit drains the worker, no lane claims anything,
// and a reviewer's lane that reaches its claim once the wait is over (a fake
// clock past the limit, or the last long lane ended) sends none, before the
// worker looks again.

import { afterEach, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Env } from "../src/env.ts";
import { laneStop, Stop } from "../src/host-stop.ts";
import * as kept from "../src/runner-state.ts";
import { beginFullWait } from "../src/worker-full-drain.ts";
import { laneDrainOf, shortRole } from "../src/worker-lane-drain.ts";
import { Lanes } from "../src/worker-lane-set.ts";
import { claimCalls, type Json, lane, waiting } from "./full-drain-support.ts";
import { endsOf, killAll, machine, program, starts } from "./runner-plan-recover-support.ts";

afterEach(killAll);

const RUN = "01HFULLDRAINPLANREVIEWRUN1";
const LIMIT_MS = 10 * 60_000;

const request = {
  name: "web#7",
  code: "web#7",
  title: "Add a team page",
  text: "Add a page that lists the team members of Acme.",
  spec: "A team page at /team that lists each member.",
};

const run = (more: Json = {}) => ({
  id: RUN,
  fence: 4,
  purpose: "plan_review",
  round: 1,
  spec_rev: 2,
  lease_ms: 600_000,
  lease_remaining_ms: 590_000,
  ...more,
});

/** A plan review's hand-off, and what its reviewer writes. */
const PLAN = {
  handoff: {
    run: run(),
    request,
    shape: {
      round: 1,
      questions: null,
      answers: [],
      plan: [
        {
          title: "Write the team page",
          text: "Add the page",
          criteria: ["The page /team lists the members by name."],
          profile: "web",
          blocked_by: [],
        },
      ],
    },
    decisions: [],
  },
  write: `printf '{"kind":"return","remarks":"looked"}' > "$HMU_PLAN_REVIEW_RESULT"`,
  field: "review",
};

/** A question review's hand-off, and what its reviewer writes. */
const QUESTIONS = {
  handoff: {
    run: run({ input: "questions", spec_rev: 0 }),
    request,
    shape: {
      round: 1,
      questions: [{ text: "Which page?", options: ["A", "B"], recommended: 1 }],
      answers: null,
    },
    decisions: [],
  },
  write: `printf '{"answers":[{"question":1,"kind":"answer","option":1,"why":"looked"}]}' > "$HMU_PLAN_REVIEW_RESULT"`,
  field: "question_review",
};

for (const [name, kind] of [
  ["plan review", PLAN],
  ["question review", QUESTIONS],
] as const) {
  test(`c3/c4: a ${name} Run is claimed with a plain claim and finished during a --full wait`, async () => {
    const m = machine();
    program(m, "review", kind.write);
    const l = lane(m, "review", waiting(), kind.handoff);
    try {
      // The reviewer's lane does not follow the hold: it claims as always.
      expect(l.stop.isDraining).toBe(false);
      expect(l.stop.claimsNothing).toBe(false);
      expect(await l.pass()).toBe("ran");
    } finally {
      l.close();
    }
    const claims = claimCalls(m).map((c) => c.path);
    expect(claims).toEqual(["/v1/projects/P1/plan-reviews/claim"]);
    expect(starts(m)).toEqual(["review"]);
    // Finished: its result is sent with the end.
    const ends = endsOf(m);
    expect(ends.map(([p]) => p)).toEqual([`/v1/projects/P1/plan-reviews/${RUN}/end`]);
    expect(ends[0]?.[1][kind.field]).toBeDefined();
    expect(ends[0]?.[1].failed).toBeUndefined();
  });
}

test("c5: the replay of a review claim made before the drain request is run during a --full wait", async () => {
  const m = machine();
  program(m, "review", PLAN.write);
  // The claim the reviewer made before the request, never answered.
  const before = kept.planAsking(m.state, (key) => ({ key, machine: "box-one" }));
  expect(existsSync(join(m.state, kept.PLAN_ASKING))).toBe(true);
  const l = lane(m, "review", waiting(), PLAN.handoff);
  try {
    expect(await l.pass()).toBe("ran");
  } finally {
    l.close();
  }
  const claims = claimCalls(m);
  expect(claims.map((c) => c.path)).toEqual(["/v1/projects/P1/plan-reviews/claim"]);
  // The same key: the claim made before is replayed, and its Run is done and ended.
  expect(claims[0]?.body.key).toBe(before.key as string);
  expect(starts(m)).toEqual(["review"]);
  expect(endsOf(m).map(([p]) => p)).toEqual([`/v1/projects/P1/plan-reviews/${RUN}/end`]);
});

test("c7: the build role makes no claim call of any kind during a --full wait, not even a replay", async () => {
  for (const replay of [false, true]) {
    const m = machine();
    program(m, "build", "touch built");
    if (replay) kept.asking(m.state, (key) => ({ key, machine: "box-one", allowed: [] }));
    const l = lane(m, "build", waiting());
    try {
      expect(l.stop.claimsNothing).toBe(true);
      expect(await l.pass()).toBe("quit");
    } finally {
      l.close();
    }
    expect(claimCalls(m)).toEqual([]);
    expect(starts(m)).toEqual([]);
    // A claim made before stays for the next worker to replay.
    expect(existsSync(join(m.state, "claim.json"))).toBe(replay);
    rmSync(m.dir, { recursive: true, force: true });
  }
});

test("c8: the shape role (shape, lead, plan lead, coordinator) makes no claim call of any kind during a --full wait", async () => {
  for (const replay of [false, true]) {
    const m = machine();
    program(m, "shape", "touch shaped");
    if (replay) {
      const make = (key: string) => ({ key, machine: "box-one", allowed: [] });
      kept.shapeAsking(m.state, make);
      kept.leadAsking(m.state, make);
      kept.planLeadAsking(m.state, (key) => ({ key, machine: "box-one" }));
    }
    const l = lane(m, "shape", waiting());
    try {
      expect(l.stop.claimsNothing).toBe(true);
      expect(await l.pass()).toBe("quit");
    } finally {
      l.close();
    }
    // No coordinator job, shape Run, lead Run or plan lead claim, though each would find work.
    expect(claimCalls(m)).toEqual([]);
    expect(starts(m)).toEqual([]);
    for (const f of ["shape-claim.json", kept.LEAD_ASKING, kept.PLAN_LEAD_ASKING])
      expect(existsSync(join(m.state, f))).toBe(replay);
    rmSync(m.dir, { recursive: true, force: true });
  }
});

test("c16: once the limit drained the worker, a reviewer's lane makes no claim of any kind, not even a replay", async () => {
  const m = machine();
  program(m, "review", PLAN.write);
  kept.planAsking(m.state, (key) => ({ key, machine: "box-one" }));
  const worker = waiting();
  const l = lane(m, "review", worker, PLAN.handoff);
  // The limit: the wait ends in the default drain.
  worker.drain();
  try {
    expect(l.stop.claimsNothing).toBe(true);
    expect(await l.pass()).toBe("quit");
  } finally {
    l.close();
  }
  expect(claimCalls(m)).toEqual([]);
  expect(starts(m)).toEqual([]);
  // The lanes of every role claim nothing from then on.
  for (const role of ["build", "shape", "review", "queue", "chat"]) {
    const [s, off] = laneStop(worker, laneDrainOf(role), !shortRole(role));
    expect(s.claimsNothing).toBe(true);
    off();
  }
});

test("c16: a short lane that reaches its claim after the limit, before the worker looks again, sends none", async () => {
  for (const ends of ["the limit", "the last long lane"] as const) {
    const m = machine();
    program(m, "review", PLAN.write);
    // A claim made before, poised to be replayed, and a plan review that waits.
    kept.planAsking(m.state, (key) => ({ key, machine: "box-one" }));
    const clock = { t: 1_000_000 };
    const out: string[] = [];
    const env = { configDir: m.configDir, var: () => undefined, out: (t: string) => out.push(t) };
    // The worker's wait, as the worker begins it, with a long lane in flight; the worker
    // does not look again (its check is not called), so it does not drain.
    const worker = new Stop(false);
    const lanes = new Lanes();
    const build = "shop/builder\u00000";
    lanes.roles.set("shop/builder", "build");
    lanes.busy.set(build, "*");
    beginFullWait({ ...env, now: () => clock.t } as unknown as Env, worker, lanes);
    // The wait is over while the reviewer's lane signs in.
    const fresh = () => {
      if (ends === "the limit") clock.t += LIMIT_MS;
      else lanes.busy.delete(build);
    };
    const l = lane(m, "review", worker, PLAN.handoff, { fresh, now: () => clock.t });
    try {
      expect(l.stop.claimsNothing).toBe(false);
      expect(await l.pass()).toBe("quit");
      expect(worker.isDraining).toBe(false);
      expect(l.stop.claimsNothing).toBe(true);
    } finally {
      l.close();
    }
    expect(claimCalls(m)).toEqual([]);
    expect(starts(m)).toEqual([]);
    // The claim made before stays for the next worker.
    expect(existsSync(join(m.state, kept.PLAN_ASKING))).toBe(true);
    rmSync(m.dir, { recursive: true, force: true });
  }
});

test("the roles split in one place: reviews and the Queue are short, the rest long", () => {
  expect(["review", "queue"].map(shortRole)).toEqual([true, true]);
  expect(["build", "shape", "chat", "plan", undefined].map(shortRole)).toEqual([
    false,
    false,
    false,
    false,
    false,
  ]);
  // A held worker holds its long lanes only; a lane started during the wait is held at once.
  const worker = waiting();
  const [long, offL] = laneStop(worker, "handover", true);
  const [short, offS] = laneStop(worker, "handover", false);
  expect([long.isHeld, long.isDraining, long.isHandingOver]).toEqual([true, true, false]);
  expect([short.isHeld, short.isDraining, short.claimsNothing]).toEqual([false, false, false]);
  offL();
  offS();
});
