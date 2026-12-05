/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker drain`: ask the worker of this machine to finish what it runs
// and exit. The request and the snapshot are files (worker-drain.ts); a
// worker is running when it holds the lock. Nothing here signals or kills.

import { type Env, EXIT_DRAIN_TIMEOUT, EXIT_NO_WORKER, EXIT_USAGE } from "./env.ts";
import { Failure } from "./failure.ts";
import { inspect, type LaneInfo, requestDrain } from "./worker-drain.ts";

export interface DrainOptions {
  /** False for `--no-wait`. */
  wait: boolean;
  /** `--timeout` in seconds, as typed. */
  timeout?: string | undefined;
}

const POLL_MS = 500;

const lane = (l: LaneInfo): string =>
  [l.role, l.address, l.id].filter((x) => x !== undefined && x !== "").join(" ");

/** What is still running, in one line: each lane with its role, agent and Run or Ticket. */
export const running = (lanes: LaneInfo[]): string =>
  lanes.length === 0 ? "nothing, the worker is finishing" : lanes.map(lane).join("; ");

function seconds(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Failure(EXIT_USAGE, "--timeout takes a number of seconds above 0", "client.usage");
  }
  return n;
}

const noWorker = () =>
  new Failure(
    EXIT_NO_WORKER,
    "no worker is running on this machine (nothing to drain); no request was written",
    "client.no_worker",
  );

const timedOut = (limit: number | undefined, left: string) =>
  new Failure(
    EXIT_DRAIN_TIMEOUT,
    `timeout after ${limit} s, the worker is still draining; still running: ${left}`,
    "client.drain_timeout",
  );

export async function workerDrain(env: Env, o: DrainOptions): Promise<void> {
  const limit = seconds(o.timeout);
  const deadline = limit === undefined ? undefined : env.now() + limit * 1000;
  // The request is written at once while the lock is held, snapshot or not.
  const r = requestDrain(env.configDir);
  if (r.state === "none") throw noWorker();
  let pid = r.pid;
  const who = pid === undefined ? "the worker" : `the worker (pid ${pid})`;
  env.out(
    r.already
      ? `${who} is already draining\n`
      : `drain requested: ${who} takes no new work and exits when its work is done\n`,
  );
  if (!o.wait) return;
  let shown: string | undefined;
  for (;;) {
    const seen = inspect(env.configDir);
    if (seen.running) pid ??= seen.status?.pid;
    // Gone, or a new worker (another pid) already took its place.
    if (!seen.running || (seen.status !== undefined && seen.status.pid !== pid)) {
      env.out("the worker has ended\n");
      return;
    }
    // A worker starting up clears leftovers once it holds the lock; if that
    // swallowed the request, write it again (a no-op when it is there).
    requestDrain(env.configDir);
    const left = seen.status === undefined ? running([]) : running(seen.status.lanes);
    if (left !== shown) {
      env.out(`still running: ${left}\n`);
      shown = left;
    }
    if (deadline !== undefined && env.now() >= deadline) {
      throw timedOut(limit, left);
    }
    await env.sleep(POLL_MS);
  }
}
