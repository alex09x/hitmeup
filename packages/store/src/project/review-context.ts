/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { review } from "@hitmeup/proto";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";
import type { Run } from "./work-runs.ts";

/**
 * Previous completed review of this Ticket and the exact commit it evaluated
 * (for an already-done claim, the main head that review checked it at).
 */
export function previousReview(db: ProjectDb, run: Run) {
  const row = read(db, (c) =>
    c
      .query<
        {
          verdict: string;
          head_sha: string | null;
          ref: string | null;
          criteria_rev: number;
          already_done: number | null;
          evidence: string | null;
        },
        [string, number]
      >(
        `SELECT r.verdict, COALESCE(r.checked_sha, b.head_sha) AS head_sha, b.ref, r.criteria_rev, b.already_done, b.evidence
       FROM work_runs r LEFT JOIN work_runs b ON b.id=r.candidate_id
      WHERE r.ticket_id=?1 AND r.fence<?2 AND r.purpose='review'
        AND r.state='done' AND r.verdict IS NOT NULL
      ORDER BY r.fence DESC LIMIT 1`,
      )
      .get(run.ticket_id, run.fence),
  );
  const groupFindings = read(db, (c) =>
    c
      .query<{ why: string }, [string]>(
        "SELECT why FROM request_group_fixes WHERE ticket_id=?1 AND landed_at IS NULL ORDER BY id",
      )
      .all(run.ticket_id)
      .map((f) => f.why),
  );
  if (row === null && groupFindings.length === 0) return null;
  return {
    head_sha: row?.head_sha ?? null,
    ref: row?.ref ?? null,
    same_criteria: row?.criteria_rev === run.criteria_rev,
    // The earlier candidate was an already-done claim: its evidence, checked at `head_sha`.
    ...(row?.already_done === 1 ? { already_done: { evidence: row.evidence } } : {}),
    verdict: row === null ? null : (review.storedVerdict(row.verdict) ?? row.verdict),
    ...(groupFindings.length === 0 ? {} : { group_findings: groupFindings }),
  };
}
