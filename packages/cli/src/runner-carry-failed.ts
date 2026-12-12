/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A kept Run whose folder cannot continue is not discarded: the folder is
// moved untouched to the salvage folder as a carry-over of the Ticket, and the
// Run ends failed with a text naming that folder, under its kept end key and
// fence. The next build Run of the Ticket takes the carry-over.

import type { Pass, Runner } from "./runner.ts";
import { planLayout } from "./runner-plan-layout.ts";
import { keepAsCarry } from "./runner-recover.ts";
import { settle } from "./runner-settle.ts";
import * as kept from "./runner-state.ts";

/** End kept Run `k` failed because its folder cannot continue, for `why`; its folder is kept as a carry-over. */
export async function carryFailed(r: Runner, k: kept.Kept, why: string): Promise<Pass> {
  r.say(`run ${kept.keptId(k)} of ${kept.keptName(k)}: not continued: ${why}`);
  const dir = keepAsCarry(r, k, why);
  // A planning Run's carry-over is of its subject: the Request of a shape Run, the Ticket of a lead Run.
  const noun = planLayout(k.handoff)?.noun ?? "the Ticket";
  const where =
    dir === undefined
      ? "; it has no folder"
      : `; the folder was moved untouched to the salvage folder ${dir} as a carry-over of ${noun}`;
  k.end = { failed: `the Run cannot continue in its folder: ${why}${where}` };
  kept.keep(r.state, k);
  await settle(r, k);
  return "ran";
}
