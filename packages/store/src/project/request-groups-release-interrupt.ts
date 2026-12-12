/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An interrupted release (no Rust counterpart): a worker drain cut the release
// Run off. That is not a failure: the group stays `releasing` and free, the
// steps the Run reported are kept, and the next Run continues it without a
// person. The report names the attempt it answers:
//   - the claim of that attempt is held: it is freed (`release_started_at`
//     cleared, `release_attempts` kept);
//   - no claim holds it yet and it is the next attempt (`release_attempts + 1`):
//     the attempt is consumed (`release_attempts` raised to it), which is the
//     durable fence: a claim for that attempt that arrives later is refused;
//   - any other report (older, further ahead, repeated, group not `releasing`)
//     changes nothing.

import type { Database } from "bun:sqlite";
import { groups } from "@hitmeup/proto";

/** The text of `end_note` while an interrupted release waits for its next Run. */
export const INTERRUPTED_NOTE =
  "A worker restart interrupted the release. The next Run continues it: it checks what is already done outside and does only what is missing.";

/** The recorded steps with the new ones whose names are not recorded yet. */
export function mergeSteps(
  old: groups.ReleaseStep[],
  added: groups.ReleaseStep[],
): groups.ReleaseStep[] {
  const out = [...old];
  const seen = new Set(old.map((s) => s.name.toLowerCase()));
  for (const s of added) {
    if (seen.has(s.name.toLowerCase())) continue;
    seen.add(s.name.toLowerCase());
    out.push(s);
  }
  return out.slice(0, groups.MAX_RELEASE_STEPS);
}

/** What an interrupted report needs of the group. */
export interface HeldGroup {
  id: string;
  state: string;
  release_attempts: number;
  release_steps: string;
  /** `release_started_at`: set while a Run holds the claim. */
  held: number | null;
}

/** Applies an interrupted report of the group (inside the caller's transaction). */
export function interruptedTx(
  tx: Database,
  g: HeldGroup,
  report: groups.ReleaseReport,
  at: number,
): { applied: boolean; state: string } {
  const none = { applied: false, state: g.state };
  if (g.state !== "releasing") return none;
  const holds = g.held !== null;
  if (holds ? report.attempt !== g.release_attempts : report.attempt !== g.release_attempts + 1)
    return none;
  const steps = mergeSteps(JSON.parse(g.release_steps) as groups.ReleaseStep[], report.steps);
  tx.query(
    `UPDATE request_groups SET release_started_at=NULL, release_attempts=?2, release_steps=?3,
            end_note=?4, rev=rev+1, updated_at=?5 WHERE id=?1`,
  ).run(g.id, report.attempt, JSON.stringify(steps), INTERRUPTED_NOTE, at);
  return { applied: true, state: "releasing" };
}
