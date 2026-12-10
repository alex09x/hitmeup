/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The quiet window of a deploy: what the worker does while it waits for few
// enough active Runs. Pure; the caller supplies the numbers and the clock.

export type Quiet = "wait" | "hold" | "go" | "limit";

export interface QuietInput {
  /** Active Runs of the worker now. */
  active: number;
  /** Runs allowed at the deploy (`quiet_threshold`). */
  threshold: number;
  /** Seconds waited so far. */
  waited: number;
  /** The longest wait (`quiet_limit_s`). */
  limit: number;
  /** Seconds before the limit from which no new Run starts (`quiet_hold_last_s`). */
  holdLast: number;
}

/**
 * `go` when the count is at or below the threshold; else `limit` when the
 * limit is reached (the deploy goes ahead, Runs are not stopped); else `hold`
 * inside the last `holdLast` seconds before the limit; else `wait`.
 */
export function quiet(i: QuietInput): Quiet {
  if (i.active <= i.threshold) return "go";
  if (i.waited >= i.limit) return "limit";
  if (i.holdLast > 0 && i.waited >= i.limit - i.holdLast) return "hold";
  return "wait";
}
