/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The grouper lane of the worker pass: the batches waiting for grouping are
// looked at no more often than every GROUPERS_CHECK_MS, and each is decided
// by an agent of the machine's catalog (chosen by Jev as for any Run), run
// for the grouper role's time limit. A stopping worker ends the agent at once.

import type { Client } from "@hitmeup/client";
import type { Stop } from "./host-stop.ts";
import { configsOf } from "./repo-places.ts";
import { chatRun } from "./worker-chat.ts";
import { groupLane } from "./worker-group-lane.ts";
import { serveGroupers } from "./worker-grouper.ts";

/** How often the worker looks for batches waiting for grouping (ms). */
export const GROUPERS_CHECK_MS = 15_000;

const MAX_OUTPUT = 256 * 1024;
const looked = new Map<string, number>();

/** Whether the grouper lane of worker `config` is due at `now`; it is then counted as looked at. */
export function groupersDue(config: string, now: number): boolean {
  const last = looked.get(config);
  if (last !== undefined && now - last < GROUPERS_CHECK_MS) return false;
  looked.set(config, now);
  return true;
}

/** The shortest `timeout_s` the project's role files on this machine set; none when none does. */
export function localCap(configDir: string, project: string): number | undefined {
  const caps = configsOf(configDir, project)
    .map((c) => c.timeout_s)
    .filter((t): t is number => t !== undefined && t > 0);
  return caps.length === 0 ? undefined : Math.min(...caps);
}

/** Group the waiting batches with the catalog's agent; how many batches were decided. */
export async function runGroupers(
  c: Client,
  config: string,
  v: (k: string) => string | undefined,
  stop: Stop | undefined,
  log: (line: string) => void,
): Promise<number> {
  // A drain ends the agent, starts none for the next attempt or batch, and does not wait for the server.
  const lane = groupLane(stop);
  try {
    const served = serveGroupers(
      c,
      (prompt, timeoutS) =>
        chatRun(
          config,
          { timeout_s: timeoutS, max_output_bytes: MAX_OUTPUT },
          prompt,
          lane.cancel,
          v,
          undefined,
          (started) => log(`grouper: ${started}`),
        ),
      log,
      lane.stopped,
      (project) => localCap(config, project),
    );
    return (await lane.until(served)) ?? 0;
  } finally {
    lane.end();
  }
}
