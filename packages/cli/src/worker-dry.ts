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

/** What a lane saw when it ended without work. */
export interface Dry {
  /** The worker clock when the lane ended. */
  at: number;
  /** The ready position the lane started in. */
  position: string;
}

/** The ready position of a device: its id (still in the ready set) and the team's wake stamp. */
export const positionOf = (device: string, stamp: string | undefined): string =>
  `${device}\0${stamp ?? ""}`;

/** Remember that a lane of `addr`, started in `position`, found no work. */
export function noteDry(lanes: Lanes, addr: string, position: string, now: number): void {
  const d = lanes.dry.get(addr);
  if (d !== undefined && d.position === position) {
    d.at = now;
    return;
  }
  lanes.dry.set(addr, { at: now, position });
}

/** Forget the record and the said reason of `addr` (its role left the ready set). */
export function clearDry(lanes: Lanes, addr: string): void {
  lanes.dry.delete(addr);
  for (const [key, runtime] of lanes.runtime) {
    if (key.startsWith(`${addr}\0`)) runtime.refusal(undefined);
  }
}

/**
 * Whether `addr` takes no new lane at `position` and `now`. A record that no longer holds is
 * dropped.
 */
export function heldBack(lanes: Lanes, addr: string, position: string, now: number): boolean {
  const d = lanes.dry.get(addr);
  if (d === undefined) return false;
  if (d.position !== position || now - d.at >= DRY_MS || now < d.at) {
    lanes.dry.delete(addr);
    return false;
  }
  return true;
}
