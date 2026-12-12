/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The claim mode of a worker lane (no Rust counterpart), chosen at the lane's
// claim boundary, not when the lane starts: a lane with unsettled work starts
// in recovery mode (HMU_WORKER_RECOVER_ONLY: `replay_only` claims, no fresh
// work), and signing in may take long enough for a `--full` drain's wait
// (a hold, host-stop.ts) to begin meanwhile. During that wait a short role
// (the reviews, the Queue) claims as always, but only where a new line of that
// role would be admitted (blocked, paused, limit waits, a deploy's quiet
// window, a free agent place); where it would not, the lane stays in recovery
// mode, so it replays a claim it made and takes no fresh work.

import type { Env } from "./env.ts";
import type { Stop } from "./host-stop.ts";
import { shortRole } from "./worker-lane-drain.ts";

/**
 * The gates a new line of a role passes before it is started (worker-schedule.ts), each read at
 * the moment of the question: a lane that signed in for a long time asks again at its claim and
 * sees the blocks, the weekly limits, the ready hint and the dry record as they are then.
 */
export interface Gates {
  draining: () => boolean;
  /** The machine's block (no worktrees folder, no space): no work of any kind is taken. */
  blocked: () => string | undefined;
  holdNew: () => boolean;
  /** The role waits for a weekly limit. */
  limitWait: () => boolean;
  /** The machine has an agent catalog its Runs may start from. */
  catalogued: () => boolean;
  /** The server's ready hint for the role's device. */
  ready: () => boolean;
  /** The role's last new lane found no work at this position and a minute has not passed. */
  heldBack: () => boolean;
  /** One more agent place is free, the asking lane's own place not counted. */
  room: () => boolean;
}

/** Whether a new line of the role would be admitted now: every gate a fresh lane passes. */
export function admitsNew(g: Gates): boolean {
  return (
    !g.draining() &&
    g.catalogued() &&
    g.blocked() === undefined &&
    !g.holdNew() &&
    !g.limitWait() &&
    g.ready() &&
    !g.heldBack() &&
    g.room()
  );
}

/**
 * The env of a lane: `HMU_WORKER_RECOVER_ONLY` (a local-only signal that lets the driver
 * reconcile without claiming fresh work) is the lane's mode read at each use, so it is the mode
 * of the claim boundary. A boolean is a mode that never changes.
 */
export function withRecovery(env: Env, recovery: boolean | (() => boolean)): Env {
  const recovering = () => (typeof recovery === "function" ? recovery() : recovery);
  return {
    ...env,
    var: (k) => (k === "HMU_WORKER_RECOVER_ONLY" ? (recovering() ? "1" : "0") : env.var(k)),
  };
}

/**
 * Whether the lane of `role` claims in recovery mode now. `started`: it began
 * in recovery mode (a lane that began as a new line never does). `admits`:
 * whether a new line of the role would be admitted now (called only during a
 * wait, at the claim).
 */
export function recoveryAtClaim(
  started: boolean,
  stop: Stop,
  role: string,
  admits: () => boolean,
): boolean {
  if (!started) return false;
  if (stop.isHeld && !stop.closed && shortRole(role)) return !admits();
  return true;
}
