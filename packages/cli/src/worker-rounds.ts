/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// New lines of one pass, round-robin (worker-schedule.ts): every role that may start a
// new line takes one per round, in job order, while the worker has room. No role takes
// all the places while another ready role has none; the queue and chat roles (one lane
// each) are candidates of the same rounds.

/** A role that may start a new line now. */
export interface Candidate {
  /** The lane its next new line takes, or undefined when it has no idle lane. */
  next(): number | undefined;
  /** Start the new line in `lane`. */
  start(lane: number): void;
}

/**
 * Start new lines of `candidates` one per role per round, in the given order, while `room()`
 * holds. A role leaves the rounds once it has no idle lane; the rounds end with the room.
 * Returns how many lines were started.
 */
export function rounds(candidates: Candidate[], room: () => boolean): number {
  let live = candidates;
  let started = 0;
  while (live.length > 0 && room()) {
    const stay: Candidate[] = [];
    for (const c of live) {
      if (!room()) break;
      const lane = c.next();
      if (lane === undefined) continue;
      c.start(lane);
      started += 1;
      stay.push(c);
    }
    live = stay;
  }
  return started;
}
