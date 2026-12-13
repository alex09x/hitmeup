/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { purposeOf, subjectOf } from "./carry-kind.ts";
import { finishCarry, release, type Salvaged, type SalvageRoots, takenBy } from "./salvage.ts";

/** The carry-over Run `runId` of hand-off `h` took and still holds in salvage folder `root`, or undefined. */
export function heldCarry(root: SalvageRoots, h: unknown, runId: string): Salvaged | undefined {
  if (runId === "") return undefined;
  return takenBy(root, purposeOf(h), subjectOf(h), runId);
}

/** Note on the carry-over Run `runId` of hand-off `h` holds that it is gone and never delivers; it stays used. */
export function releaseHeld(root: SalvageRoots, h: unknown, runId: string, why: string): void {
  const held = heldCarry(root, h, runId);
  if (held !== undefined) release(held, runId, why);
}

export function finishHeld(root: SalvageRoots, h: unknown, runId: string): void {
  const held = heldCarry(root, h, runId);
  if (held !== undefined) finishCarry(held, runId);
}
