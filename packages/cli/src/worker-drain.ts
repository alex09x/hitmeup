/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The files `hmu worker drain` and the worker talk through, in the worker's
// state folder, owner-only like the rest of it: `drain.json` (the request,
// bound to the pid of the worker it was made for) and `status.json` (the
// snapshot the worker keeps current: pid, draining, started, the lanes still
// running). Whether a worker is running is decided by one thing: another
// process holds the worker lock. Leftovers with a free lock are cleared.

import { lstatSync } from "node:fs";
import { join } from "node:path";
import { files } from "@hitmeup/client";
import { z } from "zod";
import { tryLock } from "./lock.ts";
import { persist, protectedPath, stateDir } from "./worker-state.ts";

export const REQUEST_FILE = "drain.json";
export const STATUS_FILE = "status.json";

export const DrainRequest = z.object({ pid: z.number().int().nullable(), requested: z.string() });
export type DrainRequest = z.infer<typeof DrainRequest>;

export const LaneInfo = z.object({
  /** The role (chat, queue, plan, build, review, shape...) or the worker's own lane (checks, intakes, sweep, limits). */
  role: z.string(),
  /** `<project>/<agent>` of the role; empty for the worker's own lanes. */
  address: z.string(),
  /** The Run or Ticket the lane works on, where it knows one. */
  id: z.string().optional(),
});
export type LaneInfo = z.infer<typeof LaneInfo>;

export const Status = z.object({
  pid: z.number().int(),
  draining: z.boolean(),
  started: z.string(),
  lanes: z.array(LaneInfo),
});
export type Status = z.infer<typeof Status>;

const exists = (p: string): boolean => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/** A file of the folder as JSON, after the owner-only check; undefined when it is not there. */
function load<T>(config: string, name: string, shape: z.ZodType<T>): T | undefined {
  const d = stateDir(config);
  if (!exists(join(d, name))) return undefined;
  protectedPath(d, true);
  protectedPath(join(d, name), false);
  return shape.parse(files.loadJson(d, name));
}

/** Remove both files. The caller holds the worker lock (the worker at its start, or `inspect` with a free lock). */
export function clearLeftovers(config: string): void {
  const d = stateDir(config);
  files.remove(d, REQUEST_FILE);
  files.remove(d, STATUS_FILE);
}

/** The lanes of the worker as the snapshot lists them: `busy` keys are `addr\0lane`, the worker's own lanes `name\0`. */
export function laneList(
  busy: Iterable<string>,
  named: ReadonlyMap<string, string>,
  roleOf: (address: string) => string | undefined,
): LaneInfo[] {
  return [...busy].map((key) => {
    const [address = "", lane = ""] = key.split("\0");
    const own = lane === "";
    const info: LaneInfo = {
      role: own ? address : (roleOf(address) ?? "agent"),
      address: own ? "" : address,
    };
    const id = named.get(key);
    if (id !== undefined) info.id = id;
    return info;
  });
}

export const writeStatus = (config: string, s: Status): void =>
  persist(config, STATUS_FILE, JSON.stringify(Status.parse(s)));

/**
 * Whether another process holds the worker lock of this config: the lock
 * alone decides, whatever the status file says (it may be missing, damaged or
 * not owner-only). With the lock free, a request or snapshot left behind is
 * cleared while the lock is held here, so a worker starting now is not hurt.
 */
export function workerRunning(config: string): boolean {
  const d = stateDir(config);
  if (!exists(d)) return false;
  protectedPath(d, true);
  const mine = tryLock(join(d, "lock"));
  if (mine === undefined) return true;
  using _held = mine;
  clearLeftovers(config);
  return false;
}

export type Inspected = { running: false } | { running: true; status: Status | undefined };

/** The worker of this config: `workerRunning`, and while it runs, its snapshot (undefined until it has written one). */
export function inspect(config: string): Inspected {
  if (!workerRunning(config)) return { running: false };
  return { running: true, status: load(config, STATUS_FILE, Status) };
}

/** The worker's own check, each second or so: is there a request bound to this very process? Other pids' requests are ignored. */
export function drainRequested(config: string, pid: number): boolean {
  const r = load(config, REQUEST_FILE, DrainRequest);
  // `pid: null` is a request made before the worker wrote its snapshot: it is
  // for the worker that held the lock then, and a new worker clears it at start.
  return r !== undefined && (r.pid === null || r.pid === pid);
}

export type Asked =
  | { state: "none" }
  | { state: "asked"; pid: number | undefined; already: boolean };

/**
 * Ask the running worker to drain. The request names its pid when the snapshot
 * has one; a worker that has not written its snapshot yet (starting, or its
 * writes fail) is asked all the same, with no pid. No worker (free lock):
 * "none". A request already there changes nothing.
 */
export function requestDrain(config: string, now = new Date()): Asked {
  const seen = inspect(config);
  if (!seen.running) return { state: "none" };
  const pid = seen.status?.pid;
  const had = load(config, REQUEST_FILE, DrainRequest);
  if (had !== undefined && (had.pid === null || had.pid === pid)) {
    return { state: "asked", pid, already: true };
  }
  persist(
    config,
    REQUEST_FILE,
    JSON.stringify({ pid: pid ?? null, requested: now.toISOString() } satisfies DrainRequest),
  );
  return { state: "asked", pid, already: false };
}

/** The roles whose lanes work on a Run; the others (queue, chat, checks, intakes, limits, sweep) are not Runs. */
const RUN_ROLES: ReadonlySet<string> = new Set(["shape", "build", "review"]);

/** What `hmu worker status` adds while a drain is on: the Runs left and the lanes (role, address, Run or Ticket). Undefined when no worker runs or it is not draining. */
export function drainView(config: string): { runs_left: number; lanes: LaneInfo[] } | undefined {
  const seen = inspect(config);
  if (!seen.running || seen.status === undefined || !seen.status.draining) return undefined;
  const { lanes } = seen.status;
  // A lane is a Run left only once it names its Run (`id`); one still claiming or starting has none.
  const runs = lanes.filter((l) => RUN_ROLES.has(l.role) && l.id !== undefined);
  return { runs_left: runs.length, lanes };
}

/** What the snapshot is made from:the worker's lanes (see `Lanes` in worker-schedule.ts). */
export interface Snapshotted {
  readonly busy: ReadonlyMap<string, unknown>;
  readonly named: ReadonlyMap<string, string>;
  /** The role of each `<project>/<agent>` address that has lanes. */
  readonly roles: ReadonlyMap<string, string>;
  readonly draining: boolean;
}

/**
 * The function that writes this worker's snapshot, for the lanes as they are
 * now. A failed write is said once (until one succeeds again) and never stops
 * the worker; `hmu worker drain` then sees a worker with no snapshot.
 */
export function snapshotter(
  config: string,
  started: Date,
  lanes: Snapshotted,
  say: (line: string) => void,
): () => void {
  let failed = false;
  return () => {
    try {
      writeStatus(config, {
        pid: process.pid,
        draining: lanes.draining,
        started: started.toISOString(),
        lanes: laneList(lanes.busy.keys(), lanes.named, (a) => lanes.roles.get(a)),
      });
      failed = false;
    } catch (e) {
      if (!failed) say(`the worker status file was not written (${(e as Error).message})\n`);
      failed = true;
    }
  };
}
