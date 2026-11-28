/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Agents of a project (hitmeup-store project/agents.rs). For now ending an
// agent's sessions, which removing its owner needs; the rest comes with the
// agent queries.

import type { Database } from "bun:sqlite";
import { releaseLapsed } from "./leases.ts";

/** End every open session of an agent (optionally only on one device). */
export function endSessions(
  c: Database,
  agentId: string,
  deviceId: string | null,
  now: number,
): void {
  c.query(
    "UPDATE sessions SET ended_at=?3 WHERE agent_id=?1 AND ended_at IS NULL AND (?2 IS NULL OR device_id=?2)",
  ).run(agentId, deviceId, now);
  // Their leases go back to the agent's other sessions at once.
  releaseLapsed(c, now);
}
