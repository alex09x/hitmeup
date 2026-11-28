/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How an agent runs, as each of its runners last said (hitmeup-store
// project/agent_runtime.rs): one report per reporting session (two runners
// never overwrite each other), kept only while that session may act (the
// check is in the write's transaction: a report delayed behind a revoke, a
// pause or a sign-out is not kept). A report only: what runs is decided on
// the owner's machine, never by this.

import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { sessionLive } from "./agent-sessions.ts";
import type { ProjectDb } from "./index.ts";

/** Reports older than this are forgotten when a newer one is kept. */
const KEEP_MS = 30 * 24 * 3600 * 1000;

/** One runner's last report. */
export interface Runtime {
  agent_id: string;
  /** The session that reported it. */
  session_id: string;
  /** The report (JSON, checked by the server). */
  report: string;
  reported_at: number;
  /** Whether that session may still act now. */
  live: boolean;
}

/**
 * Keep `report` as session `sessionId`'s report for agent `agentId`, if that
 * session may act now; false when it may not (nothing kept). A report is
 * never replaced by an older one (by `seq`, else by time), nor after
 * `stopped`.
 */
export function setRuntime(
  db: ProjectDb,
  agentId: string,
  sessionId: string,
  report: string,
  now: number,
): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      if (!sessionLive(tx, sessionId, agentId, now)) return false;
      const { changes } = tx
        .query(
          `INSERT INTO agent_runtime(agent_id, session_id, report, reported_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(agent_id, session_id) DO UPDATE SET
                   report=excluded.report, reported_at=excluded.reported_at
                 WHERE json_extract(agent_runtime.report, '$.state') IS NOT 'stopped'
                   AND (json_extract(excluded.report, '$.seq') > json_extract(agent_runtime.report, '$.seq')
                     OR (json_extract(agent_runtime.report, '$.seq') IS NULL
                       AND excluded.reported_at >= agent_runtime.reported_at))`,
        )
        .run(agentId, sessionId, report, now);
      tx.query("DELETE FROM agent_runtime WHERE agent_id=?1 AND reported_at<?2").run(
        agentId,
        now - KEEP_MS,
      );
      return changes > 0;
    }),
  );
}

/**
 * Agent `agentId`'s newest report and every report said since `since` (the
 * candidates for running now), the newest first, each with whether its
 * session may still act at `now`.
 */
export function runtimes(db: ProjectDb, agentId: string, since: number, now: number): Runtime[] {
  return read(db, (c) =>
    c
      .query<Omit<Runtime, "live">, [string, number]>(
        `SELECT agent_id, session_id, report, reported_at FROM agent_runtime
                 WHERE agent_id=?1 AND (reported_at>=?2 OR reported_at=(
                   SELECT MAX(reported_at) FROM agent_runtime WHERE agent_id=?1))
                 ORDER BY reported_at DESC, session_id`,
      )
      .all(agentId, since)
      .map((r) => ({ ...r, live: sessionLive(c, r.session_id, agentId, now) })),
  );
}
