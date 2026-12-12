/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the lanes that run an agent over a batch of jobs (the groupers, the
// group reviewers) share about the worker's stop and drain (no Rust
// counterpart): the lane has a Stop of its own that follows the worker's, so a
// stop or a drain of the worker ends the agent that runs at once, starts no
// agent for the next job or the next attempt, and lets the lane return without
// waiting for a request to the server. What a lane let go of stays with the
// server: the batch or the group is listed again for the next worker.

import { laneStop, type Stop } from "./host-stop.ts";

export interface GroupLane {
  /** Resolves, with a text, when the worker stops or drains: the agent that runs is ended by it. */
  cancel: Promise<string>;
  /** Whether the worker stopped or drains: no agent starts. */
  stopped: () => boolean;
  /** What `p` gives, or undefined as soon as the lane is stopped; `p` that fails later is not waited for. */
  until: <T>(p: Promise<T>) => Promise<T | undefined>;
  /** The lane ended: it follows the worker no more. */
  end: () => void;
}

/** The lane of the worker `stop` (none: one that never stops). */
export function groupLane(stop: Stop | undefined): GroupLane {
  const [own, unlink] = stop === undefined ? [undefined, () => {}] : laneStop(stop, "stop");
  let say: (why: string) => void = () => {};
  const cancel = new Promise<string>((r) => {
    say = r;
  });
  const off = own?.onStop(() => say("the worker stopped or is draining"));
  const halted = cancel.then(() => undefined);
  return {
    cancel,
    stopped: () => own?.isSet === true,
    until: (p) => {
      p.catch(() => {});
      return Promise.race([p, halted]);
    },
    end: () => {
      off?.();
      unlink();
    },
  };
}
