/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The latest limits report of each agent of a machine. A report is taken as
// a whole: one that names an agent the machine's catalog does not have is
// refused (not_found) and nothing of it is kept; an accepted one replaces
// what the machine had. An agent's report goes with the agent (see
// agent-catalog.ts `save`).

import { type AgentLimits, type AgentLimitsReport, AgentLimitsShape } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { transaction } from "../tx.ts";
import { load } from "./agent-catalog.ts";
import type { ServerDb } from "./index.ts";

/** Keep `report` as the machine's latest; every name in it must be in the machine's catalog. */
export function putAgentLimits(
  db: ServerDb,
  worker: string,
  report: AgentLimitsReport,
  now: number,
): void {
  write(db, (c) =>
    transaction(c, "DEFERRED", (tx) => {
      const known = new Set(load(tx, worker).catalog.agents.map((a) => a.name));
      const names = Object.keys(report.agents);
      if (names.some((n) => !known.has(n))) throw new StoreError({ kind: "not_found" });
      tx.query("DELETE FROM worker_agent_limits WHERE worker_id=?1").run(worker);
      for (const name of names) {
        tx.query(
          `INSERT INTO worker_agent_limits(worker_id,agent,limits,reported_at,updated_at)
            VALUES(?1,?2,?3,?4,?5)`,
        ).run(worker, name, JSON.stringify(report.agents[name]), report.at, now);
      }
    }),
  );
}

/** The limits kept for each agent of the machine, by agent name. */
export function workerAgentLimits(db: ServerDb, worker: string): Map<string, AgentLimits> {
  return read(db, (c) => {
    const rows = c
      .query<{ agent: string; limits: string }, [string]>(
        "SELECT agent,limits FROM worker_agent_limits WHERE worker_id=?1",
      )
      .all(worker);
    return new Map(
      rows.map((r) => [r.agent, AgentLimitsShape.parse(JSON.parse(r.limits))] as const),
    );
  });
}
