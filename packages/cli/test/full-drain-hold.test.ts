/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Long work the wait of `hmu worker drain --full` meets before its agent
// started (runner-hold.ts), over a fake server that has work for each long
// purpose: the claim of a build, shape, plan lead or lead Run (or of a
// coordinator job) was sent just before the request, and its answer comes
// during the wait; or the Run was still being prepared when the wait began.
// No agent starts; the Run is kept for the next worker with no end, and its
// claim is renewed while the worker waits, until the worker drains.

import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import * as kept from "../src/runner-state.ts";
import {
  type Answer,
  claimCalls,
  type Json,
  LEASE,
  lane,
  planLeadHandoff,
  REQUEST,
} from "./full-drain-support.ts";
import { leadHandoff } from "./runner-lead-support.ts";
import {
  endsOf,
  killAll,
  type Machine,
  machine,
  program,
  starts,
  until,
} from "./runner-plan-recover-support.ts";

afterEach(killAll);

const [lease, request] = [LEASE, REQUEST];

/** Work that waits for each long purpose: the claim path, the role that claims it, the answer. */
const LONG = [
  {
    purpose: "build",
    role: "build",
    path: "/runs/claim",
    handoff: {
      run: { id: "01HHOLDBUILDRUNHOLDBUILDRU", fence: 2, purpose: "build", ...lease },
      ticket: { name: "web#3", title: "Write the team page", criteria: [], profile: "web" },
      request,
    },
  },
  {
    purpose: "shape",
    role: "shape",
    path: "/shape-runs/claim",
    handoff: {
      run: { id: "01HHOLDSHAPERUNHOLDSHAPERU", fence: 3, purpose: "shape", round: 1, ...lease },
      request,
      shape: { round: 1, questions: null, answers: null },
      decisions: [],
    },
  },
  {
    purpose: "plan lead",
    role: "shape",
    path: "/plan-leads/claim",
    handoff: planLeadHandoff(),
  },
  { purpose: "lead", role: "shape", path: "/lead-runs/claim", handoff: leadHandoff() },
];

/** A gate the test opens. */
function gate() {
  let open = () => {};
  const shut = new Promise<void>((r) => {
    open = r;
  });
  return { shut, open };
}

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

const renewals = (m: Machine) => m.calls.filter((c) => c.path.endsWith("/renew"));
const said = (m: Machine) => m.said.join("\n");

for (const w of LONG) {
  test(`c9: the answer of a ${w.purpose} claim sent before a --full wait starts no agent; the Run is kept and renewed for the next worker`, async () => {
    const m = machine();
    program(m, "long", "touch started");
    const worker = new Stop(false);
    const answer = gate();
    const l = lane(m, w.role, worker, undefined, {
      answer: lateAnswer(w.path, w.handoff, answer.shut),
    });
    try {
      const pass = l.pass();
      // The claim is sent before the request; its answer comes during the wait.
      await until(() => claimCalls(m).some((c) => c.path.includes(w.path)));
      worker.hold();
      answer.open();
      // The worker waits for its other long Runs meanwhile: the Run's claim is kept alive.
      await until(() => renewals(m).length >= 3);
      expect(starts(m)).toEqual([]);
      // The wait is over: the worker drains, and the lane ends.
      worker.drain();
      expect(await pass).toBe("quit");
    } finally {
      l.close();
    }
    expect(starts(m)).toEqual([]);
    expect(endsOf(m)).toEqual([]);
    // Kept for the next worker: no end, marked to begin again with its end key and fence.
    const id = (w.handoff.run as Json).id as string;
    const records = kept.all(m.state).map((k) => [kept.keptId(k), k.end, k.restart]);
    expect(records).toEqual([[id, null, true]]);
    expect(said(m)).toContain(`run ${id} of `);
    expect(said(m)).toContain("not begun during the drain's wait");
    // Only the one claim was sent.
    expect(claimCalls(m).filter((c) => c.path.includes(w.path))).toHaveLength(1);
  });
}

test("c9: a plan lead Run the wait meets while it is being prepared starts no agent and is preserved", async () => {
  const m = machine();
  program(m, "long", "touch started");
  const worker = new Stop(false);
  const chosen = gate();
  const w = LONG[2] as (typeof LONG)[number];
  let choosing = false;
  const l = lane(m, w.role, worker, undefined, {
    answer: lateAnswer(w.path, w.handoff, Promise.resolve()),
    choosing: () => {
      choosing = true;
      return chosen.shut;
    },
  });
  try {
    const pass = l.pass();
    // Claimed and renewed before the request; the request comes while its agent is chosen.
    await until(() => choosing);
    expect(renewals(m)).toHaveLength(1);
    worker.hold();
    chosen.open();
    await until(() => said(m).includes("preserved"));
    expect(starts(m)).toEqual([]);
    worker.drain();
    expect(await pass).toBe("quit");
  } finally {
    l.close();
  }
  expect(starts(m)).toEqual([]);
  expect(endsOf(m)).toEqual([]);
  const records = kept.all(m.state);
  const id = (w.handoff.run as Json).id as string;
  expect(records.map((k) => [kept.keptId(k), k.end])).toEqual([[id, null]]);
});

test("c9: the answer of a coordinator job claim sent before a --full wait starts no Coordinator; the claim is kept renewed until the worker drains", async () => {
  const m = machine();
  program(m, "long", "touch started");
  const worker = new Stop(false);
  const answer = gate();
  // A short lease: its claim is renewed every second (the least interval).
  const job = {
    job: { link: "L", ask: "A", message: "M1", fence: 1, lease_ms: 1500 },
    question: { text: "Which API?", author: "planner", author_project: "other" },
    ticket: { name: "web#1", title: "API", text: "x", criteria: [] },
    request: { code: "web", title: "Site", text: "a site" },
    thread: [],
  };
  const l = lane(m, "shape", worker, undefined, {
    answer: lateAnswer("/ask-jobs/claim", job, answer.shut),
  });
  try {
    const pass = l.pass();
    await until(() => claimCalls(m).some((c) => c.path.includes("/ask-jobs/claim")));
    worker.hold();
    answer.open();
    // Preserved before its Coordinator started; while the worker waits for its other long
    // Runs the job's claim is renewed, past its lease, and the pass goes on.
    await until(() => said(m).includes("coordinator job M1: preserved"));
    await until(() => renewals(m).length >= 3, 10_000);
    let ended = false;
    void pass.then(() => {
      ended = true;
    });
    await Bun.sleep(50);
    expect(ended).toBe(false);
    expect(renewals(m).every((c) => c.path.endsWith("/ask-jobs/renew"))).toBe(true);
    expect(starts(m)).toEqual([]);
    // The wait is over: the worker drains, the renewal ends, the next pass claims nothing.
    worker.drain();
    expect(await pass).toBe("ran");
    const renewed = renewals(m).length;
    expect(await l.pass()).toBe("quit");
    await Bun.sleep(1200);
    expect(renewals(m)).toHaveLength(renewed);
  } finally {
    l.close();
  }
  expect(starts(m)).toEqual([]);
  expect(endsOf(m)).toEqual([]);
  expect(said(m)).toContain("coordinator job M1: preserved");
  expect(existsSync(join(m.state, "coordinate-jobs", "m1.json"))).toBe(true);
  expect(claimCalls(m)).toHaveLength(1);
}, 20_000);
