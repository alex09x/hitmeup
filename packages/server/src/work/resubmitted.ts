/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The report of a fix round that changed no code, for the reviewer of the
// candidate it sent back: the newest such fix Run on that candidate.

import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { type Run, workRunsOf } from "@hitmeup/store/src/project/work-runs.ts";

/** How many of the Ticket's newest Runs are looked at. */
const LOOKED_AT = 50;

/**
 * `{fix_report: {run, report}}` for candidate `b`, when a fix Run of its Ticket
 * ended "unchanged" on it and left words; else nothing (the hand-off of a
 * candidate never resubmitted keeps its shape).
 */
export function resubmitted(
  db: ProjectDb,
  b: Run,
): { fix_report?: { run: string; report: string } } {
  const fix = workRunsOf(db, b.ticket_id, LOOKED_AT).find(
    (r) =>
      r.purpose === "fix" && r.candidate_id === b.id && r.state === "done" && r.report !== null,
  );
  return fix === undefined || fix.report === null
    ? {}
    : { fix_report: { run: fix.id, report: fix.report } };
}
