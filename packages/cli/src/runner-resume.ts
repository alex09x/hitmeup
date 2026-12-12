/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A kept build Run that was preserved has no end and a resume record in its
// folder. A later pass (the agent of the Run is not alive: a preserve stops it)
// does not fail it as interrupted: it renews the claim with the kept fence
// first, then enters the Run again, which checks the folder against the
// record's manifest and starts the agent in the same folder with the continue
// prompt (or goes straight to the steps after the agent when the agent had
// ended its work). The end uses the kept end key and fence; an end that failed
// to send is sent by a later pass with the same key, as for any kept Run. A kept
// Run with no resume record is left to the pass as before.

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Pass, Runner } from "./runner.ts";
import { doRun } from "./runner-drive.ts";
import { str } from "./runner-place.ts";
import { folderOfKept, keepAsCarry } from "./runner-recover.ts";
import { forget, renew } from "./runner-settle.ts";
import * as kept from "./runner-state.ts";
import { Watch } from "./runner-watch.ts";
import { readResume } from "./saved-work.ts";

/** Why the folder of a Run the server says is gone is kept. */
export const GONE = "the server said the Run is gone";

/** Whether kept Run `k` is a build Run (a fix is one too) that may hold a resume record. */
export function isBuild(k: kept.Kept): boolean {
  if (kept.runKind(k) !== "runs") return false;
  const purpose = str(k.handoff, "run", "purpose") || "build";
  return purpose === "build" || purpose === "fix";
}

/**
 * Resume kept Run `k` when it was preserved (no end, a resume record in its
 * folder): what the pass did with it, "kept" when it is left for a later pass
 * (a drain starts no agent), undefined when it is not such a Run.
 */
export async function resumeKept(r: Runner, k: kept.Kept): Promise<Pass | "kept" | undefined> {
  if (k.end !== null || !isBuild(k)) return undefined;
  const folder = folderOfKept(r, k);
  // No agent folder: the Run's build ended and took its folder away; no work is saved in it.
  if (!existsSync(join(folder, "agent")) || readResume(folder).kind === "missing") return undefined;
  if (r.stop.isSet) return "quit";
  const [id, name] = [kept.keptId(k), kept.keptName(k)];
  if (r.stop.isDraining) {
    r.say(`run ${id} of ${name}: preserved; the record is kept for the next worker`);
    return "kept";
  }
  const asked = performance.now();
  // The claim first, with the kept fence. A server that cannot be reached throws:
  // the pass fails, and the record and the folder stay.
  const renewed = await Promise.race([renew(r, k), r.stop.stopped().then(() => "stop" as const)]);
  if (renewed === "stop") return "quit";
  if (!renewed) {
    // Its delivery never comes, and its work is kept for the next Run of the Ticket.
    r.say(`run ${id} of ${name}: gone; nothing is sent`);
    keepAsCarry(r, k, GONE);
    await forget(r, k);
    return "ran";
  }
  r.say(`run ${id} of ${name}: preserved earlier; it continues in its folder`);
  return doRun(r, k, new Watch(asked, r.lease(k.handoff)), true);
}
