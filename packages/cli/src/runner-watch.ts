/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The local stop deadline of a Run (crates/hmu/src/runner_watch.rs). The
// server takes a Run away when its claim is not renewed in time; a Runner
// that cannot reach the server does not learn that, so it keeps a deadline
// of its own on a clock that only goes forward, counted from when it asked
// (the claim, then each confirmed renewal), less a margin. Past it, the
// Runner neither runs, nor pushes, nor reports a result.

export class Watch {
  #until: number;

  /** For a claim (or a renewal) asked at `asked` (performance.now ms) that holds for `leaseMs`. */
  constructor(
    asked: number,
    readonly leaseMs: number,
  ) {
    const margin = Math.min(Math.max(leaseMs / 10, 2000), leaseMs / 2);
    this.#until = asked + (leaseMs - margin);
  }

  /** The server confirmed a renewal that was asked at `asked`. */
  confirmed(asked: number): void {
    this.#until = new Watch(asked, this.leaseMs).deadline;
  }

  /** When the Run stops if nothing more is confirmed. */
  get deadline(): number {
    return this.#until;
  }

  /** How often to renew: three tries in the time one claim holds. */
  get every(): number {
    return this.leaseMs / 3;
  }
}
