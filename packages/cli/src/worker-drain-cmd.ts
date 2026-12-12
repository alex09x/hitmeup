/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker drain`: ask the worker of this machine to hand over its work
// and exit. The worker claims nothing more of any kind, hands over each Run
// whose agent runs detached (the agent runs on, for the next worker to adopt),
// preserves each Run whose agent it cannot leave running, stops its Queue
// passes (their claims stay) and chat answers, and exits at once: it waits for
// no agent. The command prints one line per Run (`handed over: RUN ...`,
// `preserved: RUN ...`, `stopped: ...`). The request and the snapshot are
// files (worker-drain.ts); a worker is running when it holds the lock.
// Nothing here signals or kills.
//
// `--full` first waits for the Runs in flight, up to the worker's own
// `drain_timeout_minutes` (worker-full-drain.ts): reviews and the Queue go on
// meanwhile and are listed as running, nothing long is claimed. When the limit
// is reached the worker hands over the rest and says so in one line, which
// the command prints too; it exits 0 once the worker has ended. `--timeout`
// is the command's own wait either way (exit 6, the worker keeps draining).

import { type Env, EXIT_DRAIN_TIMEOUT, EXIT_NO_WORKER, EXIT_USAGE } from "./env.ts";
import { Failure } from "./failure.ts";
import {
  askedWorkerEnded,
  type DrainedRun,
  drainedLine,
  drainedOf,
  inspect,
  type LaneInfo,
  requestDrain,
} from "./worker-drain.ts";

export interface DrainOptions {
  /** False for `--no-wait`. */
  wait: boolean;
  /** `--timeout` in seconds, as typed. */
  timeout?: string | undefined;
  /** `--full`: wait for the Runs in flight, up to the worker's `drain_timeout_minutes`. */
  full?: boolean | undefined;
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

/** Print each Run of `runs` not printed yet (`said` holds the ids printed). */
function say(env: Env, runs: readonly DrainedRun[] | undefined, said: Set<string>): void {
  for (const r of runs ?? []) {
    if (said.has(r.id)) continue;
    said.add(r.id);
    env.out(`${drainedLine(r)}\n`);
  }
}

/**
 * `at` is the time of the request (tests give their own; otherwise it is read
 * inside the guard, where the lock holder is chosen). The request is for
 * the worker that holds the lock now; the command waits for that worker, and
 * decides it has ended from the lock and the snapshot's `started`, never from
 * a pid (a snapshot left by an earlier worker names another pid).
 */
export async function workerDrain(env: Env, o: DrainOptions, at?: Date): Promise<void> {
  const limit = seconds(o.timeout);
  const deadline = limit === undefined ? undefined : env.now() + limit * 1000;
  // The request is written at once while the lock is held, snapshot or not.
  const r = requestDrain(env.configDir, at, o.full === true);
  if (r.state === "none") throw noWorker();
  const who = r.pid === undefined ? "the worker" : `the worker (pid ${r.pid})`;
  if (r.already) env.out(`${who} is already draining\n`);
  else if (r.full)
    env.out(
      `drain requested (--full): ${who} waits for its Runs up to its drain_timeout_minutes while reviews and the Queue go on, then hands over or preserves the rest and exits\n`,
    );
  else
    env.out(
      `drain requested: ${who} claims nothing more, hands over or preserves its Runs and exits\n`,
    );
  if (!o.wait) return;
  const said = new Set<string>();
  let shown: string | undefined;
  // The worker's line about the limit of a `--full` drain, printed once.
  let limitSaid = false;
  const sayLimit = (line: string | undefined) => {
    if (line === undefined || limitSaid) return;
    limitSaid = true;
    env.out(`${line}\n`);
  };
  for (;;) {
    const seen = inspect(env.configDir);
    // Gone (the lock is free), or a later worker started after the request.
    // A snapshot of another pid that started before the request is the
    // worker asked (it is starting, or an older snapshot is not yet replaced).
    if (askedWorkerEnded(seen, r.requested)) {
      // The Runs it handed over before it went, as it kept them past its exit.
      const kept = drainedOf(env.configDir, r.requested);
      say(env, kept?.runs, said);
      sayLimit(kept?.limit);
      env.out("the worker has ended\n");
      return;
    }
    const status = seen.running ? seen.status : undefined;
    say(env, status?.runs, said);
    sayLimit(status?.limit);
    const left = running(status?.lanes ?? []);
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
