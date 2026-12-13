/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What each live machine of an account last reported, as a stamp
// (hitmeup-store server/workers.rs `worker_report_stamps`): an open work
// stream compares the stamps to tell a changed report.

import { createHash } from "node:crypto";
import type { WorkerReport } from "@hitmeup/proto";
import { read } from "../conn.ts";
import type { ServerDb } from "./index.ts";

/** Counts are read on a timer. Refusal changes are delivered immediately. */
export function workerReportState(report: WorkerReport | null): string {
  if (report === null) return "\0";
  const { lane_activity, seq: _seq, ...state } = report;
  const refusals = new Set<string>();
  for (const { project_id, repo, role, why } of lane_activity ?? []) {
    if (why !== undefined) refusals.add(JSON.stringify([project_id, repo, role, why]));
  }
  return JSON.stringify({ ...state, refusals: [...refusals].sort() });
}

/** Machine id → a stamp of its report, for the account's live machines. */
export function workerReportStamps(db: ServerDb, account: string): Map<string, string> {
  return read(db, (c) => {
    const rows = c
      .query<{ id: string; report: string | null }, [string]>(
        "SELECT id,report FROM workers WHERE account_id=?1 AND revoked_at IS NULL",
      )
      .all(account);
    return new Map(
      rows.map((r) => [
        r.id,
        createHash("sha256")
          .update(workerReportState(r.report === null ? null : JSON.parse(r.report)))
          .digest("base64url"),
      ]),
    );
  });
}
