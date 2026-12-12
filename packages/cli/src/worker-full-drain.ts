/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The wait of `hmu worker drain --full` in the worker (no Rust counterpart).
// The worker's Stop is held (host-stop.ts): the long lanes (build, shape,
// lead, coordinator, chat; shortRole in worker-lane-drain.ts) claim nothing
// more, not even a replay, and the scheduler starts none, while the Runs they
// do now run on; the review roles and the Queue claim and finish their short
// work as always. The wait ends when no long lane is left (short work never
// prolongs it) or at `drain_timeout_minutes` (the limit, one line in the
// log); either way the worker then drains as the default drain does: it
// claims nothing of any kind, hands over, preserves or stops each lane in
// flight, and exits. The claims close the moment the wait is over (its limit
// or the last long lane), in every lane and in the scheduler, not only when
// the worker next looks.

import type { Env } from "./env.ts";
import type { Stop } from "./host-stop.ts";
import { DRAIN_TIMEOUT_MINUTES, loadLimits } from "./route-config.ts";
import type { Lanes } from "./worker-lane-set.ts";

/** The worker's limit on a `--full` drain, in minutes; the default when the routing file is not read. */
function limitMinutes(env: Env): number {
  try {
    return loadLimits(env.configDir, env.var).drainTimeoutMinutes;
  } catch (e) {
    env.out(
      `drain_timeout_minutes not read (${(e as Error).message}); the limit is ${DRAIN_TIMEOUT_MINUTES} minutes\n`,
    );
    return DRAIN_TIMEOUT_MINUTES;
  }
}

/** The one line the worker logs when a `--full` drain reaches its limit. */
export const limitLine = (minutes: number, left: number): string =>
  `drain limit reached: ${minutes} minutes (drain_timeout_minutes) passed; ${left} Runs still in flight are handed over, preserved or stopped and the worker exits`;

/**
 * Begin the wait of a `--full` drain of the worker whose Stop is `stop`: the
 * limit is read now (`env.now()` is its clock), the Stop is held, one line is
 * said. What it gives is the check, called about every second and whenever
 * the worker looks: it ends the wait by draining `stop` once no long lane is
 * left in `lanes` or the limit has come (then with the limit line, once).
 */
export function beginFullWait(env: Env, stop: Stop, lanes: Lanes): () => void {
  const minutes = limitMinutes(env);
  const until = env.now() + minutes * 60_000;
  const limited = () => env.now() >= until;
  lanes.waiting = true;
  // Looked at by each claim of every lane, so none is sent once the wait is over, even
  // before the next look here drains the worker.
  stop.closeWhen(() => limited() || lanes.longLanes().length === 0);
  stop.hold();
  env.out(
    `draining (--full): ${lanes.agentLanes()} Runs in flight; the worker waits for its long Runs up to ${minutes} minutes, reviews and the Queue go on, nothing long is claimed\n`,
  );
  lanes.changed();
  return () => {
    if (stop.isDraining || stop.isSet) return;
    if (limited()) {
      lanes.limit = limitLine(minutes, lanes.agentLanes());
      env.out(`${lanes.limit}\n`);
    } else if (lanes.longLanes().length > 0) {
      return;
    } else {
      env.out("drain wait over: no long Run is left to wait for\n");
    }
    lanes.waiting = false;
    stop.drain();
  };
}
