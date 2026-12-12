/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The rules of the claim mode of a lane (worker-claim-mode.ts) that the
// worker's scheduler and supervisor apply; their effect through the worker
// itself (the admission checks, a sign-in that crosses into the wait) is in
// full-drain-claim-mode-e2e.test.ts.

import { expect, test } from "bun:test";
import { admitsNew, type Gates, recoveryAtClaim, withRecovery } from "../src/worker-claim-mode.ts";
import { waiting } from "./full-drain-support.ts";

/** The gates of a role a new line of which would be admitted; `over` changes some of them. */
const open = (over: Partial<Gates> = {}): Gates => ({
  draining: () => false,
  blocked: () => undefined,
  holdNew: () => false,
  limitWait: () => false,
  catalogued: () => true,
  ready: () => true,
  heldBack: () => false,
  room: () => true,
  ...over,
});

test("a new line is admitted only where every gate passes", () => {
  expect(admitsNew(open())).toBe(true);
  const refusals: Partial<Gates>[] = [
    { draining: () => true },
    { blocked: () => "no space" },
    { holdNew: () => true },
    { limitWait: () => true },
    { catalogued: () => false },
    { ready: () => false },
    { heldBack: () => true },
    { room: () => false },
  ];
  for (const over of refusals) expect(admitsNew(open(over))).toBe(false);
});

test("the mode of a lane that began as a new line is plain; a long role's lane in the wait stays in recovery mode", () => {
  const worker = waiting();
  expect(recoveryAtClaim(false, worker, "review", () => false)).toBe(false);
  // A long role takes no fresh work during the wait (its lane is held and starts none); asked anyway,
  // its mode is the one it started in.
  expect(recoveryAtClaim(true, worker, "build", () => true)).toBe(true);
  // The wait is over (closed): the claim is not sent at all; the mode is the one it started in.
  worker.closeWhen(() => true);
  expect(recoveryAtClaim(true, worker, "review", () => true)).toBe(true);
});

test("the lane's env reads its mode at each use", () => {
  let recovering = true;
  const env = withRecovery(
    {
      configDir: "/x",
      out: () => {},
      err: () => {},
      write: () => {},
      var: (k) => (k === "OTHER" ? "v" : undefined),
      openUrl: () => false,
      sleep: async () => {},
      hostname: "box",
      prompt: () => undefined,
      now: () => 0,
    },
    () => recovering,
  );
  expect(env.var("HMU_WORKER_RECOVER_ONLY")).toBe("1");
  recovering = false;
  expect(env.var("HMU_WORKER_RECOVER_ONLY")).toBe("0");
  expect(env.var("OTHER")).toBe("v");
});
