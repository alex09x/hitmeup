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
// state folder, owner-only like the rest of it: `drain.json` (the request) and
// `status.json` (the snapshot the worker keeps current: pid, draining, started,
// the lanes still running). Whether a worker is running is decided by one
// thing: another process holds the worker lock. Leftovers with a free lock are
// cleared.
//
// One rule says whom a request is for: the worker that held the worker lock
// when the request was made. A worker reads the time (`since`) inside the
// guard, just before it takes the lock, and keeps it as `started` in its
// snapshot; a request made at or after that time is for it, an older one is
// not. A request reads its own time inside the same guard, where the lock
// holder is chosen, so neither time can be read before a wait for the guard
// and used after it. The pid in the request is for messages only. The guard
// (worker-drain-guard.ts) makes the worker's start, a request and the clearing
// of leftovers happen one at a time.

import { lstatSync } from "node:fs";
import { join } from "node:path";
import { files } from "@hitmeup/client";
import { z } from "zod";
import { type FileLock, tryLock } from "./lock.ts";
import { guarded } from "./worker-drain-guard.ts";
import { lockWorker, persist, prepare, protectedPath, stateDir } from "./worker-state.ts";

export const REQUEST_FILE = "drain.json";
export const STATUS_FILE = "status.json";

export const DrainRequest = z.object({
  pid: z.number().int().nullable(),
  requested: z.string(),
  /** `--full`: wait for the long Runs up to `drain_timeout_minutes` first (worker-full-drain.ts). */
  full: z.boolean().optional(),
});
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

/** What a drain did with one Run in flight (or Queue entry, or chat answer). */
export const DrainedRun = z.object({
  outcome: z.enum(["handed over", "preserved", "stopped"]),
  /** The Run id (a coordinator job, a Queue entry's Ticket or a chat answer where it is no Run). */
  id: z.string(),
  role: z.string(),
  address: z.string(),
});
export type DrainedRun = z.infer<typeof DrainedRun>;

export const Status = z.object({
  pid: z.number().int(),
  draining: z.boolean(),
  started: z.string(),
  lanes: z.array(LaneInfo),
  /** What the drain did with each Run so far (an older worker's snapshot has none). */
  runs: z.array(DrainedRun).optional(),
  /** The line the worker logged when a `--full` drain reached its limit. */
  limit: z.string().optional(),
});
export type Status = z.infer<typeof Status>;

/**
 * `drained.json`: what the drain of a worker did with each Run, kept after
 * the worker exits (the snapshot goes with it), so `hmu worker drain` can say
 * every Run of a worker that exited before it looked. `requested` is the time
 * of the request the worker drained on; the next drain writes it anew.
 */
export const DRAINED_FILE = "drained.json";
const DrainedFile = z.object({
  requested: z.string(),
  runs: z.array(DrainedRun),
  limit: z.string().optional(),
});
type DrainedFile = z.infer<typeof DrainedFile>;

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

/** The time a request was made at, in ms; NaN for a request that names no time. */
const madeAt = (r: DrainRequest): number => Date.parse(r.requested);

/** The request in the folder when it is for the worker whose lock time is `since`; a damaged or unreadable one is for nobody. */
function requestFor(config: string, since: Date): DrainRequest | undefined {
  try {
    const r = load(config, REQUEST_FILE, DrainRequest);
    return r !== undefined && madeAt(r) >= since.getTime() ? r : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Remove the snapshot, and the request too, except a request made at or after
 * `before` (the time the worker read just before it took the lock: it was made
 * while that worker held the lock, so it is for it). Without `before` the
 * request goes as well. The caller holds the worker lock (the worker at its
 * start or end, or `inspect` with a free lock). Under the guard, so no request
 * is written between the look at it and its removal.
 */
export const clearLeftovers = (config: string, before?: Date): void =>
  guarded(config, () => clearHeld(config, before));

/** The clearing itself; the caller holds the guard and the worker lock. */
function clearHeld(config: string, before?: Date): void {
  const d = stateDir(config);
  files.remove(d, STATUS_FILE);
  if (before !== undefined && requestFor(config, before) !== undefined) return;
  files.remove(d, REQUEST_FILE);
}

/** The worker lock, and the time the worker read just before it took it. */
export interface Started {
  readonly held: FileLock;
  readonly since: Date;
}

/**
 * A worker's start: the time read, the worker lock taken and the leftovers
 * cleared (see `clearLeftovers`) in one guarded step. The time is read inside
 * the guard, just before the lock is taken, so a request made to the earlier
 * lock holder is older than it and one made to this worker is not (requests
 * are made under the same guard). `given` is the time the tests choose. A
 * command that finds the lock held then sees a folder the holder has cleared,
 * never the snapshot or the old request of an earlier worker.
 */
export function startWorker(config: string, given?: Date): Started {
  prepare(config);
  return guarded(config, () => {
    const since = given ?? new Date();
    const held = lockWorker(config);
    try {
      clearHeld(config, since);
    } catch (e) {
      held.close();
      throw e;
    }
    return { held, since };
  });
}

/** `startWorker` for the callers that need the lock only. */
export const takeWorkerLock = (config: string, since?: Date): FileLock =>
  startWorker(config, since).held;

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
  // Under the guard: a worker starting now has its lock and its cleared folder, or has not begun.
  return guarded(config, () => {
    const mine = tryLock(join(d, "lock"));
    if (mine === undefined) return true;
    using _held = mine;
    clearHeld(config);
    return false;
  });
}

export type Inspected = { running: false } | { running: true; status: Status | undefined };

/** The worker of this config: `workerRunning`, and while it runs, its snapshot (undefined until it has written one). */
export function inspect(config: string): Inspected {
  if (!workerRunning(config)) return { running: false };
  return { running: true, status: load(config, STATUS_FILE, Status) };
}

/**
 * The worker's own check, each second or so: is there a request made at or
 * after `since`, the time this worker read just before it took the lock?
 * Whatever pid it names; an older request is for an earlier worker.
 */
export function drainRequested(config: string, since: Date): boolean {
  return drainRequestOf(config, since) !== undefined;
}

/** The request `drainRequested` finds, with the time it was made at; undefined when there is none. */
export const drainRequestOf = (config: string, since: Date): DrainRequest | undefined =>
  requestFor(config, since);

/**
 * The Runs the drain asked at `requested` handed over, preserved or stopped,
 * and its limit line, as the worker kept them in `drained.json`; undefined
 * when it kept none for that request (an older worker, or another drain's).
 */
export function drainedOf(config: string, requested: Date): DrainedFile | undefined {
  try {
    const f = load(config, DRAINED_FILE, DrainedFile);
    if (f === undefined || Date.parse(f.requested) !== requested.getTime()) return undefined;
    return f;
  } catch {
    return undefined;
  }
}

export type Asked =
  | { state: "none" }
  | { state: "asked"; pid: number | undefined; already: boolean; requested: Date; full?: true };

/**
 * Ask the running worker to drain (`full`: `--full`). A request is `already`
 * there only when it was made at or after the `started` of the snapshot read
 * now; with no snapshot, or an older request, it is written again with the
 * time `now`. A plain request made during a `--full` wait turns it into the
 * plain drain (same time). `requested` is the time of the request in force,
 * `full` whether it is a `--full` one. The pid (when the snapshot has one) is
 * for messages. No worker (free lock): "none".
 */
export function requestDrain(config: string, given?: Date, full = false): Asked {
  return guarded(config, (): Asked => {
    // Read inside the guard, where the lock holder is chosen: the request can
    // never carry a time from before a worker that started while it waited for
    // the guard (tests give their own time).
    const now = given ?? new Date();
    const seen = inspect(config);
    if (!seen.running) return { state: "none" };
    const pid = seen.status?.pid;
    const had =
      seen.status === undefined ? undefined : requestFor(config, new Date(seen.status.started));
    if (had !== undefined) {
      // A plain request during a `--full` wait makes the request in force a plain one.
      if (had.full === true && !full)
        persist(config, REQUEST_FILE, JSON.stringify({ ...had, full: false }));
      const waits = had.full === true && full ? { full: true as const } : {};
      return { state: "asked", pid, already: true, requested: new Date(madeAt(had)), ...waits };
    }
    const waits = full ? { full: true as const } : {};
    const r: DrainRequest = { pid: pid ?? null, requested: now.toISOString(), ...waits };
    persist(config, REQUEST_FILE, JSON.stringify(r));
    return { state: "asked", pid, already: false, requested: now, ...waits };
  });
}

/**
 * Whether the worker that was asked at `requested` is gone: the lock is free,
 * or the snapshot names a worker that started after the request (a later one).
 * A snapshot that started before it, whatever its pid, is the worker asked.
 */
export function askedWorkerEnded(seen: Inspected, requested: Date): boolean {
  if (!seen.running) return true;
  return seen.status !== undefined && Date.parse(seen.status.started) > requested.getTime();
}

/** The roles whose lanes work on a Run; the others (queue, chat, checks, intakes, limits, sweep) are not Runs. */
const RUN_ROLES: ReadonlySet<string> = new Set(["shape", "build", "review"]);

/** What `hmu worker status` adds while a drain is on. */
export interface DrainView {
  /** The Run lanes still handing over or preserving their Run. */
  runs_left: number;
  /** The lanes still running (role, address, Run or Ticket). */
  lanes: LaneInfo[];
  /** The Runs whose agent runs on for the next worker. */
  handed_over: DrainedRun[];
  /** The Runs kept to resume in their folder (their agent was stopped), or kept before they began. */
  preserved: DrainedRun[];
  /** The Queue passes stopped with their claim kept, and the chat answers stopped. */
  stopped: DrainedRun[];
}

/** What `hmu worker status` adds while a drain is on (see DrainView). Undefined when no worker runs or it is not draining. */
export function drainView(config: string): DrainView | undefined {
  const seen = inspect(config);
  if (!seen.running || seen.status === undefined || !seen.status.draining) return undefined;
  const { lanes, runs = [] } = seen.status;
  // A lane is a Run left only once it names its Run (`id`); one still claiming or starting has none.
  const done = new Set(runs.map((r) => r.id));
  const left = lanes.filter((l) => RUN_ROLES.has(l.role) && l.id !== undefined && !done.has(l.id));
  const of = (o: DrainedRun["outcome"]) => runs.filter((r) => r.outcome === o);
  return {
    runs_left: left.length,
    lanes,
    handed_over: of("handed over"),
    preserved: of("preserved"),
    stopped: of("stopped"),
  };
}

/** One line of what a drain did with a Run: `handed over: RUN (build shop/builder)`. */
export const drainedLine = (r: DrainedRun): string =>
  `${r.outcome}: ${r.id} (${[r.role, r.address].filter((x) => x !== "").join(" ")})`;

/** What the snapshot is made from:the worker's lanes (see `Lanes` in worker-schedule.ts). */
export interface Snapshotted {
  readonly busy: ReadonlyMap<string, unknown>;
  readonly named: ReadonlyMap<string, string>;
  /** The role of each `<project>/<agent>` address that has lanes. */
  readonly roles: ReadonlyMap<string, string>;
  readonly draining: boolean;
  /** Whether a `--full` drain's wait is on (shown as draining too). */
  readonly waiting: boolean;
  /** The time of the drain request the worker acts on, once it drains. */
  readonly request: string | undefined;
  /** What the drain did with each Run so far. */
  readonly runs: readonly DrainedRun[];
  /** The line said when a `--full` drain reached its limit. */
  readonly limit: string | undefined;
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
      const limit = lanes.limit === undefined ? {} : { limit: lanes.limit };
      writeStatus(config, {
        pid: process.pid,
        draining: lanes.draining || lanes.waiting,
        started: started.toISOString(),
        lanes: laneList(lanes.busy.keys(), lanes.named, (a) => lanes.roles.get(a)),
        runs: [...lanes.runs],
        ...limit,
      });
      // Kept past the worker's exit: the drain command says each Run of a worker gone already.
      if (lanes.request !== undefined)
        persist(
          config,
          DRAINED_FILE,
          JSON.stringify({ requested: lanes.request, runs: lanes.runs, ...limit }),
        );
      failed = false;
    } catch (e) {
      if (!failed) say(`the worker status file was not written (${(e as Error).message})\n`);
      failed = true;
    }
  };
}
