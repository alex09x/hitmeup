/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker's push of its agents' limits report (agent-limits-report.ts):
// after the quota reads of each pass, in a lane of its own so it never holds
// up the pass. Only a changed agents part is sent, at most one try a minute;
// a failed push is logged and tried again later, and never throws.

import { type Client, putAgentLimits } from "@hitmeup/client";
import { buildLimitsReport } from "./agent-limits-report.ts";
import { active, type Cached } from "./worker-catalog.ts";
import type { Lanes } from "./worker-lane-set.ts";
import { type Adapter, adapters as acpAdapters } from "./worker-limits-acp.ts";
import { pollLimits, READ_LANES } from "./worker-limits-poll.ts";
import type { Policy } from "./worker-policy.ts";

/** The least time between two tries of a push (ms). */
export const PUSH_EVERY_MS = 60_000;

/** What the worker remembers of its pushes. */
export interface LimitsPush {
  /** The agents part last accepted by the server. */
  sent?: string;
  /** Unix ms of the last try. */
  triedAt?: number;
  /** The failure last written to the log: the same one is not written again. */
  said?: string | undefined;
}

export type PushOutcome = "sent" | "unchanged" | "wait" | "failed" | "none";

/** Push the report of catalog `c` when its agents part changed and a minute passed since the last try. */
export async function pushLimits(
  client: Client,
  config: string,
  c: Cached | undefined,
  state: LimitsPush,
  now: number,
  log: (line: string) => void = () => {},
): Promise<PushOutcome> {
  try {
    if (c === undefined || !active(c)) return "none";
    const report = buildLimitsReport(config, c, now);
    const key = JSON.stringify(report.agents);
    if (key === state.sent) return "unchanged";
    if (state.triedAt !== undefined && now - state.triedAt < PUSH_EVERY_MS) return "wait";
    state.triedAt = now;
    await putAgentLimits(client, report);
    state.sent = key;
    state.said = undefined;
    return "sent";
  } catch (e) {
    const why = (e as Error).message;
    if (why !== state.said)
      log(`limits: the agents' limits report was not sent (${why}); it is tried again later`);
    state.said = why;
    return "failed";
  }
}

const LANE = "limits-report\0";

/**
 * The quota reads that are due (worker-limits-poll.ts), then, in a lane of its
 * own, the report's push once those reads have ended: the report carries the
 * weeks they saved, never the ones before them. The pass does not wait.
 * The push takes its own time from `clock` once the reads have ended: the
 * pass's `now` is older than the readings they saved and than the try itself.
 */
export function limitsPass(
  client: Client,
  config: string,
  v: (k: string) => string | undefined,
  catalog: Cached | undefined,
  p: Policy,
  lanes: Lanes,
  now: number = Date.now(),
  log: (line: string) => void = () => {},
  acp: Adapter[] = acpAdapters(catalog, p),
  clock: () => number = Date.now,
): void {
  pollLimits(config, v, catalog, p, lanes, now, log, acp);
  if (lanes.busy.has(LANE)) return;
  // Taken now, while the reads this pass started are still the ones running.
  const reads = READ_LANES.map((k) => lanes.whenFree(k));
  lanes.spawn(LANE, undefined, async () => {
    await Promise.all(reads);
    await pushLimits(client, config, catalog, lanes.limitsPush, clock(), log);
  });
}
