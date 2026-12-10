/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A builder or reviewer role whose last new lane found no work (the claim
// answered run:null) gets no new lane while the ready position it saw holds:
// the same ready device and the same team wake stamp, for under a minute.

import type { Lanes } from "./worker-lane-set.ts";

/** How long a role that found no work waits for its ready position to change (ms). */
export const DRY_MS = 60_000;

const OWN_WHY = "the last claim found no work; waiting for the work to change or 60 s";

/** What a lane saw when it ended without work. */
export interface Dry {
  /** The worker clock when the lane ended. */
  at: number;
  /** The ready position the lane started in. */
  position: string;
  /** The distinct reasons the lanes saw: the server's why, or none (the scheduler's own reason). */
  whys: Set<string | undefined>;
}

/** The ready position of a device: its id (still in the ready set) and the team's wake stamp. */
export const positionOf = (device: string, stamp: string | undefined): string =>
  `${device}\0${stamp ?? ""}`;

/** Remember that a lane of `addr`, started in `position`, found no work. */
export function noteDry(
  lanes: Lanes,
  addr: string,
  position: string,
  now: number,
  why: string | undefined,
): void {
  const d = lanes.dry.get(addr);
  if (d !== undefined && d.position === position) {
    d.at = now;
    d.whys.add(why);
    return;
  }
  lanes.dry.set(addr, { at: now, position, whys: new Set([why]) });
}

/** Forget the record and the said reason of `addr` (its role left the ready set). */
export function clearDry(lanes: Lanes, addr: string): void {
  lanes.dry.delete(addr);
  lanes.drySaid.delete(addr);
}

/**
 * Whether `addr` takes no new lane at `position` and `now`. A record that no longer holds is
 * dropped; the reason is said once through `say` while it holds.
 */
export function heldBack(
  lanes: Lanes,
  addr: string,
  position: string,
  now: number,
  say: (line: string) => void,
): boolean {
  const d = lanes.dry.get(addr);
  if (d === undefined) return false;
  if (d.position !== position || now - d.at >= DRY_MS || now < d.at) {
    // The said reason stays: the same reason is not said again when lanes start anew.
    lanes.dry.delete(addr);
    return false;
  }
  let said = lanes.drySaid.get(addr);
  if (said === undefined) {
    said = new Set();
    lanes.drySaid.set(addr, said);
  }
  for (const w of d.whys) {
    const why = w ?? OWN_WHY;
    if (said.has(why)) continue;
    say(`nothing taken: ${why}`);
    said.add(why);
  }
  return true;
}
