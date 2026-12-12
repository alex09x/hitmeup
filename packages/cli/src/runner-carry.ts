/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A kept Run that took a carry-over and was interrupted before its end was
// kept (its Runner died under it) is not settled as interrupted: the
// carry-over is that Run's alone, so the Run is done again, the carry-over
// taken again by the same Run. The server's word that the Run is gone leaves
// a note on the carry-over, which stays used (no other Run gets it); a server
// that cannot be reached keeps everything as it is.

import { heldCarry, releaseHeld } from "./carry-over.ts";
import type { Pass, Runner } from "./runner.ts";
import { doRun } from "./runner-drive.ts";
import { isPlanKept } from "./runner-plan-layout.ts";
import { forget, renew } from "./runner-settle.ts";
import * as kept from "./runner-state.ts";
import { Watch } from "./runner-watch.ts";
import { salvageRoot } from "./salvage.ts";

/** Why a gone Run's carry-over gets a note. */
export const GONE = "the server said the Run is gone";

/** Note on the carry-over kept Run `k` of Runner `r` holds that the server said the Run is gone. */
export function releaseGone(r: Runner, k: kept.Kept): void {
  try {
    releaseHeld(salvageRoot(r.env.configDir), k.handoff, kept.keptId(k), GONE);
  } catch (e) {
    r.say(`run ${kept.keptId(k)}: its carry-over got no note (${(e as Error).message})`);
  }
}

/**
 * Resume kept Run `k` when it holds a carry-over and has no end yet: what
 * the pass did with it, "kept" when it is left for a later pass (a drain
 * starts no agent), undefined when it is not such a Run (it is settled).
 */
export async function resumeHeld(r: Runner, k: kept.Kept): Promise<Pass | "kept" | undefined> {
  if (k.end !== null || !(kept.runKind(k) === "runs" || isPlanKept(k))) return undefined;
  const id = kept.keptId(k);
  if (heldCarry(salvageRoot(r.env.configDir), k.handoff, id) === undefined) return undefined;
  if (r.stop.isSet) return "quit";
  const name = kept.keptName(k);
  if (r.stop.isDraining) {
    r.say(`run ${id} of ${name}: holds a carry-over; the record is kept for the next worker`);
    return "kept";
  }
  const asked = performance.now();
  // A server that cannot be reached throws: the pass fails, and the record and the carry-over stay.
  const renewed = await Promise.race([renew(r, k), r.stop.stopped().then(() => "stop" as const)]);
  if (renewed === "stop") return "quit";
  if (!renewed) {
    releaseGone(r, k);
    r.say(`run ${id} of ${name}: gone; the carry-over it took stays used in the salvage folder`);
    await forget(r, k);
    return "ran";
  }
  r.say(`run ${id} of ${name}: interrupted; it is done again with the carry-over it took`);
  return doRun(r, k, new Watch(asked, r.lease(k.handoff)));
}
