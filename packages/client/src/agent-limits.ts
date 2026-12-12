/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The limits report of a machine's agents, PUT by its worker
// (machine-authenticated); the server keeps the latest per machine and agent.

import { AGENT_LIMITS_PATH, type AgentLimitsReport } from "@hitmeup/proto";
import { putJson } from "./admin.ts";
import type { Client } from "./client.ts";

/** Send the machine's limits report. */
export async function putAgentLimits(c: Client, report: AgentLimitsReport): Promise<void> {
  await putJson(c, AGENT_LIMITS_PATH, report);
}
