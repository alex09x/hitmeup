/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A role's lane under the worker's drain (no Rust counterpart): the lane runs
// with a Stop of its own that follows the worker's (host-stop.ts, laneStop).
// The drain hands over the Run of a Runner lane (build, shape, lead,
// coordinator job, Ticket review, plan review, question review: its agent runs
// on detached, or the Run is preserved when its agent cannot be adopted),
// stops a Queue pass with its claim kept, and stops a chat answer as a stop
// does. Each Run so handled is recorded once in the lanes, said in the worker
// log and shown by `hmu worker status` and `hmu worker drain`.
//
// The one place that says which roles do short work and which long, for the
// wait of `hmu worker drain --full` (worker-full-drain.ts). Short: the review
// role (its Runner's purposes are the Ticket review, the plan review and the
// question review) and the Queue role (a Queue pass); they claim as always
// during the wait. Long: the build role (build Runs), the shape role (shape,
// lead, plan lead and coordinator jobs), the chat role (chat answers) and any
// other role; they claim nothing during the wait, not even a replay.

import type { Env } from "./env.ts";
import { type LaneDrain, laneStop, type Stop } from "./host-stop.ts";
import { drainedLine } from "./worker-drain.ts";
import type { Lanes } from "./worker-lane-set.ts";
import type { Drained } from "./worker-lanes.ts";

/** How a lane of `role` takes the worker's drain. */
export function laneDrainOf(role: string): LaneDrain {
  if (role === "queue") return "preserve";
  if (role === "chat") return "stop";
  return "handover";
}

/** The roles whose work is short: they go on claiming during a `--full` drain's wait. */
const SHORT_ROLES: ReadonlySet<string> = new Set(["review", "queue"]);

/** Whether a lane of `role` does short work (see above); an unknown role is long. */
export const shortRole = (role: string | undefined): boolean =>
  role !== undefined && SHORT_ROLES.has(role);

/** What the lane tells the worker of a Run the drain handled. */
export type DrainedNote = (outcome: Drained, id: string) => void;

/**
 * Run lane `key` of role `role` (`tool`: "*" for an agent lane) in `lanes`:
 * `task` gets the lane's own Stop, which follows the worker's `stop`, and the
 * note by which it records each Run the drain handled.
 */
export function spawnRoleLane(
  env: Env,
  lanes: Lanes,
  stop: Stop,
  key: string,
  role: string,
  tool: string | undefined,
  task: (own: Stop, drained: DrainedNote) => Promise<void>,
): void {
  const drained: DrainedNote = (o, id) => {
    const run = lanes.drained(key, o, id);
    if (run !== undefined) env.out(`${drainedLine(run)}\n`);
  };
  lanes.spawn(key, tool, async () => {
    const [own, unlink] = laneStop(stop, laneDrainOf(role), !shortRole(role));
    try {
      await task(own, drained);
    } finally {
      unlink();
      // A Queue pass the drain stopped keeps its claim; it names the Ticket of its entry.
      const id = lanes.named.get(key);
      if (own.isPreserving && id !== undefined) drained("stopped", id);
    }
  });
}
