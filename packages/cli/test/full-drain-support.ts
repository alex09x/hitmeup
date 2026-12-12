/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Runner of one lane of a worker during the wait of `hmu worker drain
// --full`, over a fake server that records every call (runner-plan-recover-
// support.ts): its Stop follows the worker's as a worker lane's does.

import { join } from "node:path";
import type { Env } from "../src/env.ts";
import { laneStop, Stop } from "../src/host-stop.ts";
import { Runner } from "../src/runner.ts";
import * as kept from "../src/runner-state.ts";
import { laneDrainOf, shortRole } from "../src/worker-lane-drain.ts";
import { within } from "../src/worker-scope.ts";
import { cfgFor } from "./runner-end-kinds-support.ts";
import type { Machine } from "./runner-plan-recover-support.ts";

export type Json = Record<string, unknown>;

/** The lease of the Runs the fake servers give. */
export const LEASE = { lease_ms: 600_000, lease_remaining_ms: 590_000 };

/** The Request of the long work the fake servers give. */
export const REQUEST = {
  name: "web#9",
  code: "web#9",
  title: "Add a team page",
  text: "Add a page that lists the team members of Acme.",
  spec: "A team page at /team that lists each member.",
};

/** The answer to a plan lead claim: the lead round of a plan whose reviews reached the limit. */
export const planLeadHandoff = (): Json => ({
  run: {
    id: "01HHOLDPLANLEADHOLDPLANLEA",
    fence: 6,
    purpose: "plan_lead",
    round: 4,
    input: "lead",
    spec_rev: 3,
    ...LEASE,
  },
  request: REQUEST,
  shape: {
    round: 3,
    questions: null,
    answers: null,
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
  remarks: [{ round: 3, by: "reviewer-a", remarks: "Sort order is not stated.", at: 3 }],
  feedback: "Sort order is not stated.",
  decisions: [],
});

/** A fake client: what it answers to `method path` (after `m` recorded the call). */
export type Answer = (method: string, path: string) => Promise<unknown>;

/** A fake server that has the review `handoff` to give once, a coordinator job, and work for every claim. */
export function server(handoff?: Json): Answer {
  let given = false;
  return async (_method, path) => {
    if (path.includes("/plan-reviews/claim")) {
      if (handoff === undefined || given) return { run: null };
      given = true;
      return handoff;
    }
    // Every other claim would find work: the drain, not an empty queue, must hold it back.
    if (path.includes("/ask-jobs/claim")) return { job: { id: "J1" } };
    if (path.includes("/claim")) return { run: { id: "01HSOMEOTHERRUN" } };
    return {};
  };
}

export interface LaneOptions {
  /** What the server answers; `server(handoff)` when not given. */
  answer?: Answer;
  /** Called as the Runner signs in, before it claims. */
  fresh?: () => void;
  /** The clock of the Runner's env. */
  now?: () => number;
  /** Waited for each time the role's router chooses the agent of a Run. */
  choosing?: () => Promise<void>;
  /** `worker` is the lane's own Stop already (a worker lane's, spawnRoleLane): used as it is. */
  own?: boolean;
}

/** A Runner of `m` for role `role` in a lane whose Stop follows the worker's `worker`. */
export function lane(m: Machine, role: string, worker: Stop, handoff?: Json, o: LaneOptions = {}) {
  const [stop, unlink] =
    o.own === true ? [worker, () => {}] : laneStop(worker, laneDrainOf(role), !shortRole(role));
  const env: Env = {
    configDir: m.configDir,
    out: (t) => m.said.push(t.trimEnd()),
    err: (t) => m.said.push(t.trimEnd()),
    write: () => {},
    var: () => undefined,
    openUrl: () => false,
    sleep: (ms) => Bun.sleep(Math.min(ms, 20)),
    hostname: "box-one",
    prompt: () => undefined,
    now: o.now ?? (() => Date.now()),
  };
  const answer = o.answer ?? server(handoff);
  const own = {
    key: { project_id: "P1", project: "shop", agent: role, agent_id: "A" },
    client: {
      call: async (method: string, path: string, b?: { body?: unknown }) => {
        m.calls.push({ method, path, body: (b?.body ?? {}) as Json });
        return answer(method, path);
      },
    },
    fresh: async () => o.fresh?.(),
    recover: async () => {},
  };
  const lock = kept.lockState(m.state);
  const cfg = cfgFor([m.bin], []);
  const r = new Runner(
    env,
    own as never,
    stop,
    `shop/${role}`,
    cfg,
    m.state,
    role === "shape",
    lock,
    role === "review",
  );
  const slot = {
    agentId: "A",
    policy: join(m.configDir, "policy.json"),
    state: m.state,
    router: {
      choose: async () => {
        await o.choosing?.();
        return { argv: [m.bin], acp: false };
      },
      blocked: async () => undefined,
    },
  };
  return {
    stop,
    pass: () => within(slot, () => r.pass()),
    close: () => {
      unlink();
      lock[Symbol.dispose]();
    },
  };
}

/** The claim calls `m`'s server got, any kind (Runs, shape Runs, leads, plan reviews, coordinator jobs). */
export const claimCalls = (m: Machine) => m.calls.filter((c) => c.path.includes("/claim"));

/** A worker in a `--full` drain's wait: its Stop is held. */
export function waiting(): Stop {
  const worker = new Stop(false);
  worker.hold();
  return worker;
}
