/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Run of any purpose (build, shape, lead, Ticket review, plan review, question
// review) whose agent this worker has just let go for a handover (no Rust
// counterpart): the claim is renewed once more so that the
// next worker has a whole lease to adopt it. When the server answers that the
// Run is gone, nobody may deliver it: the released agent is stopped (only if
// its handover record still names that process), no end is sent, and the Run's
// folder becomes a carry-over of its purpose and subject. A renewal the server
// gave no answer to is no lost claim: the handover stays for the next worker.

import { join } from "node:path";
import type { Runner } from "./runner.ts";
import { GONE, releaseGone } from "./runner-carry.ts";
import { RECORD_FILE, readRecord } from "./runner-handover.ts";
import { planLayout, scopesOf } from "./runner-plan-layout.ts";
import { carryLost, folderOfKept, stopAdopted } from "./runner-recover.ts";
import { renew, settleGone } from "./runner-settle.ts";
import * as kept from "./runner-state.ts";

/** What the last renewal of a released Run found: held, gone, or no answer from the server. */
export type LastRenewal = "held" | "gone" | "unanswered";

/** Renew the claim of `k` once more after its agent was released. */
export const renewReleased = (r: Runner, k: kept.Kept): Promise<LastRenewal> =>
  renew(r, k).then(
    (held) => (held ? "held" : "gone"),
    () => "unanswered",
  );

/**
 * The server said released planning Run `k` is gone: its agent is stopped, its
 * folder kept as a carry-over, and its record forgotten. Nothing is sent.
 */
export async function goneAfterRelease(r: Runner, k: kept.Kept): Promise<void> {
  const layout = planLayout(k.handoff);
  // A build Run's agent works in its `agent` folder, a planning Run's in its last scope.
  const folder = folderOfKept(r, k);
  const scope = layout === undefined ? join(folder, "agent") : scopesOf(folder, layout).at(-1);
  const rec = scope === undefined ? undefined : readRecord(join(scope, "agent", RECORD_FILE));
  if (rec !== undefined && rec.run === kept.keptId(k)) await stopAdopted(rec);
  releaseGone(r, k);
  await carryLost(r, k, GONE);
  await settleGone(r, k);
}
