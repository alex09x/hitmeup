/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A long Run the wait of `hmu worker drain --full` met before its agent
// started (no Rust counterpart): the hold (host-stop.ts) closes the claims of
// the long lanes, but the answer to a claim sent just before it, or a Run that
// was still making its checkout, would start a long agent. None starts: the
// Run is kept for the next worker as a drain keeps it (marked to begin again
// when no work of it was saved, runner-restart.ts; with its resume record
// otherwise), noted as preserved, so the wait does not wait for its lane, and
// its claim is renewed as an ordinary Run's is until the worker drains, so it
// is not retired while the other long Runs are waited for; a coordinator job
// so kept is renewed the same way (runner-coordinate-answer.ts, holdOver).
// Its lane is noted as drained, so the wait does not count it as long work
// and the worker does not count it against its agent places
// (worker-lane-set.ts). An agent that runs already goes on to its end.

import type { Pass, Runner } from "./runner.ts";
import { renew } from "./runner-settle.ts";
import * as kept from "./runner-state.ts";
import type { Watch } from "./runner-watch.ts";
import { noteDrained } from "./worker-lanes.ts";

/** Whether a hold keeps a Run's agent from starting: one not adopted, whose agent has not started. */
export const heldBeforeStart = (r: Runner, adopted: boolean, launched: boolean): boolean =>
  r.stop.isHeld && !adopted && !launched;

/** Whether the hold still keeps this lane: it has not handed over, preserved or stopped yet. */
const holding = (r: Runner): boolean =>
  r.stop.isHeld && !r.stop.isHandingOver && !r.stop.isPreserving && !r.stop.isSet;

/**
 * Resolves once the hold no longer keeps this lane: the lane hands over,
 * preserves or stops (the worker drains); at once when no hold keeps it.
 */
export function holdOver(r: Runner): Promise<void> {
  if (!holding(r)) return Promise.resolve();
  return Promise.race([r.stop.handingOver(), r.stop.preserved(), r.stop.stopped()]);
}

/**
 * Keep Run `k`, which the hold met before it began, for the next worker
 * (`fresh`: no work of it was saved, so it begins again), and keep its claim
 * until the worker drains (holdLease).
 */
export async function keepHeld(
  r: Runner,
  k: kept.Kept,
  watch: Watch,
  fresh: boolean,
): Promise<Pass> {
  const [id, name] = [kept.keptId(k), kept.keptName(k)];
  if (fresh) kept.markRestart(r.state, k);
  r.say(
    `run ${id} of ${name}: not begun during the drain's wait; the record is kept for the next worker`,
  );
  noteDrained("preserved", id);
  return holdLease(r, k, watch);
}

/**
 * Renew the claim of kept Run `k`, whose agent does not run, every `watch.every`
 * while the hold lasts: until the lane hands over, preserves or stops (the
 * worker drains). A renewal with no answer is tried again; the server's word
 * that the Run is gone ends it, and the next worker settles the record.
 */
export async function holdLease(r: Runner, k: kept.Kept, watch: Watch): Promise<Pass> {
  const over = holdOver(r).then(() => "over" as const);
  const id = kept.keptId(k);
  while (holding(r)) {
    const tick = r.env.sleep(watch.every).then(() => "tick" as const);
    if ((await Promise.race([over, tick])) === "over") break;
    const renewed = await Promise.race([renew(r, k).catch(() => undefined), over]);
    if (renewed === "over") break;
    if (renewed === false) {
      r.say(`run ${id}: gone while it was kept; the next worker settles its record`);
      break;
    }
  }
  return "quit";
}
