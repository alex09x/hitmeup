/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Run the worker's drain let go before any agent of it started (no Rust
// counterpart): claimed and renewed, but stopped while its checkout or prompt
// was made, or before it began at all. No work of it was saved, so there is no
// resume record and no handover record. Its kept record is marked, and the
// next worker does not settle it as interrupted: it renews the claim with the
// kept fence first and begins the Run again, with the same end key. The
// server's word that the Run is gone forgets it; a server that cannot be
// reached fails the pass and keeps the record.

import { pinRun, rememberNotOffered } from "./route-gone.ts";
import type { Pass, Runner } from "./runner.ts";
import { doRun } from "./runner-drive.ts";
import { forget, renew } from "./runner-settle.ts";
import * as kept from "./runner-state.ts";
import { Watch } from "./runner-watch.ts";

/**
 * Begin kept Run `k` again when a drain let it go before its agent started:
 * what the pass did with it, "kept" when it is left for a later pass (a drain
 * starts nothing), undefined when it is not such a Run.
 */
export async function restartKept(r: Runner, k: kept.Kept): Promise<Pass | "kept" | undefined> {
  if (k.end !== null || k.restart !== true) return undefined;
  if (r.stop.isSet) return "quit";
  const [id, name] = [kept.keptId(k), kept.keptName(k)];
  if (r.stop.isDraining || r.stop.claimsNothing) {
    r.say(`run ${id} of ${name}: not begun; the record is kept for the next worker`);
    return "kept";
  }
  const asked = performance.now();
  // The claim first, with the kept fence. A server that cannot be reached throws: the pass
  // fails, and the record stays for a later pass.
  const renewed = await Promise.race([renew(r, k), r.stop.stopped().then(() => "stop" as const)]);
  if (renewed === "stop") return "quit";
  if (!renewed) {
    r.say(`run ${id} of ${name}: gone; nothing is sent`);
    await forget(r, k);
    return "ran";
  }
  if (k.modelRetry) {
    pinRun(id, k.modelRetry.agent);
    for (const model of k.modelRetry.refused) rememberNotOffered(k.modelRetry.agent, model);
  }
  delete k.restart;
  kept.keep(r.state, k);
  r.say(`run ${id} of ${name}: restarting the saved Run`);
  return doRun(r, k, new Watch(asked, r.lease(k.handoff)));
}
