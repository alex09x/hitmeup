/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A kept build Run that was handed over has no end and, in its agent folder, a
// handover record of the current format that names its agent (running, or
// ended with its exit file). A later pass does not fail it as interrupted: it
// renews the claim with the kept fence first, before any wait for the agent,
// then enters the Run again, which keeps the folder and the checkout as they
// are and adopts the agent (waits for it with its original time limit) instead
// of starting one. While it waits the claim is renewed as for any Run; a
// renewal the server gives no answer to never stops the agent and is tried
// again. After the agent the Run goes on as usual, and its end uses the kept
// end key and fence. A renewal with no answer before the adoption fails the
// pass: the record and the agent stay, and every later pass tries again.
// A Run whose folder does not note the commit its checkout started from is not
// adopted: its folder becomes a carry-over of the Ticket and the Run ends failed.
// A preserved Run (resume record) is resumed instead (runner-resume.ts).

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Pass, Runner } from "./runner.ts";
import { doRun } from "./runner-drive.ts";
import { type Handover, RECORD_FILE, readRecord } from "./runner-handover.ts";
import { folderOfKept, keepAsCarry, startOf, stopAdopted } from "./runner-recover.ts";
import { GONE, isBuild } from "./runner-resume.ts";
import { forget, renew, settle } from "./runner-settle.ts";
import * as kept from "./runner-state.ts";
import { Watch } from "./runner-watch.ts";
import { readResume } from "./saved-work.ts";

/**
 * The handover record of kept Run `k` when it was handed over: a build Run
 * with no end and no resume record, whose agent folder holds a record of the
 * current format for this Run and its own checkout; otherwise undefined.
 */
export function handedOver(r: Runner, k: kept.Kept): Handover | undefined {
  if (k.end !== null || !isBuild(k)) return undefined;
  const folder = folderOfKept(r, k);
  const tree = join(folder, "agent", "tree");
  if (!existsSync(tree) || readResume(folder).kind !== "missing") return undefined;
  const rec = readRecord(join(folder, "agent", "agent", RECORD_FILE));
  if (rec === undefined || rec.run !== kept.keptId(k)) return undefined;
  return resolve(rec.cwd) === resolve(tree) ? rec : undefined;
}

/**
 * Adopt the agent of kept Run `k` when it was handed over: what the pass did
 * with it, "kept" when it is left for a later pass (a drain adopts nothing),
 * undefined when it is not such a Run.
 */
export async function adoptKept(r: Runner, k: kept.Kept): Promise<Pass | "kept" | undefined> {
  const rec = handedOver(r, k);
  if (rec === undefined) return undefined;
  if (r.stop.isSet) return "quit";
  const [id, name] = [kept.keptId(k), kept.keptName(k)];
  if (r.stop.isDraining) {
    r.say(`run ${id} of ${name}: handed over; the record is kept for the next worker`);
    return "kept";
  }
  const asked = performance.now();
  // The claim first, with the kept fence. A server that cannot be reached throws:
  // the pass fails, and the record and the agent stay for a later pass.
  const renewed = await Promise.race([renew(r, k), r.stop.stopped().then(() => "stop" as const)]);
  if (renewed === "stop") return "quit";
  if (!renewed) {
    // Its delivery never comes: the agent stops, and its work is kept for the next Run of the Ticket.
    r.say(`run ${id} of ${name}: gone; nothing is sent`);
    await stopAdopted(rec);
    keepAsCarry(r, k, GONE);
    await forget(r, k);
    return "ran";
  }
  if (startOf(join(folderOfKept(r, k), "agent")) === undefined) return carryUnnoted(r, k, rec);
  r.say(`run ${id} of ${name}: handed over earlier; its agent is adopted in its folder`);
  return doRun(r, k, new Watch(asked, r.lease(k.handoff)), false, rec);
}

/** Why a handed-over Run whose folder notes no start is not adopted. */
export const NO_START =
  "its folder does not note the commit its checkout started from, and the work is not taken on a guessed base";

/**
 * Kept Run `k`, handed over by a worker that noted no start commit, is not
 * adopted: its agent is stopped (only if `rec` still names that process), its
 * folder is kept untouched as a carry-over of the Ticket, and the Run ends
 * failed with a text naming the salvage folder. The next Run of the Ticket
 * takes the carry-over.
 */
async function carryUnnoted(r: Runner, k: kept.Kept, rec: Handover): Promise<Pass> {
  r.say(`run ${kept.keptId(k)} of ${kept.keptName(k)}: not adopted: ${NO_START}`);
  await stopAdopted(rec);
  const dir = keepAsCarry(r, k, NO_START);
  k.end = {
    failed: `the Run cannot continue in its folder: ${NO_START}; the folder was moved untouched to the salvage folder ${dir} as a carry-over of the Ticket`,
  };
  kept.keep(r.state, k);
  await settle(r, k);
  return "ran";
}
