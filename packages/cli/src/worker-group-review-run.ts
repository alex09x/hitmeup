/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The group review lane of the worker pass: the groups waiting for a verdict
// are looked at no more often than every GROUP_REVIEWS_CHECK_MS, and each is
// judged by an agent of the machine's catalog (chosen by Jev as for any Run),
// run for the reviewer role's time limit. A stopping worker ends the agent at once.

import type { Client } from "@hitmeup/client";
import type { Stop } from "./host-stop.ts";
import { chatRun } from "./worker-chat.ts";
import { groupLane } from "./worker-group-lane.ts";
import { serveGroupReviews } from "./worker-group-review.ts";
import { localCap } from "./worker-grouper-run.ts";

/** How often the worker looks for groups waiting for a review verdict (ms). */
export const GROUP_REVIEWS_CHECK_MS = 15_000;

const MAX_OUTPUT = 256 * 1024;
const looked = new Map<string, number>();

/** Whether the group review lane of worker `config` is due at `now`; it is then counted as looked at. */
export function groupReviewsDue(config: string, now: number): boolean {
  const last = looked.get(config);
  if (last !== undefined && now - last < GROUP_REVIEWS_CHECK_MS) return false;
  looked.set(config, now);
  return true;
}

/** Review the waiting groups with the catalog's agent; how many verdicts were sent. */
export async function runGroupReviews(
  c: Client,
  config: string,
  v: (k: string) => string | undefined,
  stop: Stop | undefined,
  log: (line: string) => void,
): Promise<number> {
  // A drain ends the agent, starts none for the next attempt or group, and does not wait for the server.
  const lane = groupLane(stop);
  try {
    const served = serveGroupReviews(
      c,
      (prompt, timeoutS) =>
        chatRun(
          config,
          { timeout_s: timeoutS, max_output_bytes: MAX_OUTPUT },
          prompt,
          lane.cancel,
          v,
          undefined,
          (started) => log(`group review: ${started}`),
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
