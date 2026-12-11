/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The earlier acceptance of a Ticket, for the reviewer of a candidate that was
// rebuilt after it (a new base, a new patch): who accepted, the note, the head
// that was accepted and the verdict that head had.

import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { workAcceptances } from "@hitmeup/store/src/project/work-acceptance-note.ts";
import type { Run } from "@hitmeup/store/src/project/work-runs.ts";

/** What the hand-off says of an earlier acceptance. */
export interface EarlierAcceptance {
  kind: "person" | "lead";
  note: string | null;
  head_sha: string | null;
  verdict: unknown;
}

/**
 * `{earlier_acceptance}` for candidate `b`, when its Ticket was accepted before `b`
 * was made (the newest acceptance, by a person or by the lead); else nothing.
 */
export function earlierAcceptance(
  db: ProjectDb,
  b: Run,
): { earlier_acceptance?: EarlierAcceptance } {
  const { person, lead } = workAcceptances(db, b.ticket_id, b.id);
  const found = [
    person === null ? null : { kind: "person" as const, a: person },
    lead === null ? null : { kind: "lead" as const, a: lead },
  ]
    .filter((x) => x !== null && x.a.at <= b.created_at && x.a.head_sha !== b.head_sha)
    .sort((x, y) => (y?.a.seq ?? 0) - (x?.a.seq ?? 0))[0];
  if (found === undefined || found === null) return {};
  const { kind, a } = found;
  return { earlier_acceptance: { kind, note: a.note, head_sha: a.head_sha, verdict: a.verdict } };
}
