/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Lanes (crates/hmu/src/worker_lanes.rs): one role of the worker runs
// several Runs at once, each in a lane of its own (claim keys, kept records,
// Run folders, session). Lane 0 is the role's own state folder, so what an
// older worker left there is found and settled as before.

import { AsyncLocalStorage } from "node:async_hooks";
import { basename, dirname, join } from "node:path";

import type { LaneRuntime } from "./worker-lane-runtime.ts";

interface Lane {
  runtime?: LaneRuntime;
  lane: number;
  /** `<worktrees>/<project>` of the machine owner's routing file, when set. */
  root?: string;
  /** Called with the id of the Run or Ticket this lane works on now, or undefined when it has none. */
  named?: (id: string | undefined) => void;
  /** Called when this lane's claim found no work (run:null), with the server's why when it gave one. */
  empty?: (why: string | undefined) => boolean;
  /** Called when a drain handed over, preserved or stopped the Run (or Queue entry, or answer) `id`. */
  drained?: (outcome: Drained, id: string) => void;
}

/** What a drain did with a Run in flight: its agent runs on for the next worker, it is kept to resume, or it was stopped. */
export type Drained = "handed over" | "preserved" | "stopped";

const lanes = new AsyncLocalStorage<Lane>();

/** Run `f` in lane `l`. */
export const inLane = <T>(l: Lane, f: () => Promise<T>): Promise<T> => lanes.run(l, f);

export const laneRuntime = () => lanes.getStore()?.runtime;

export const noteTaken = (run?: string): void => laneRuntime()?.taken(run);

/** The lane of this task; 0 outside the worker. */
export const currentLane = () => lanes.getStore()?.lane ?? 0;

/** Tell the worker which Run or Ticket this lane works on now (undefined: none); a no-op outside the worker. */
export const noteWork = (id: string | undefined): void => lanes.getStore()?.named?.(id);

/** Tell the worker what a drain did with Run `id` of this lane; a no-op outside the worker. */
export const noteDrained = (outcome: Drained, id: string): void =>
  lanes.getStore()?.drained?.(outcome, id);

/**
 * Record a completed empty poll. The lane reports any changed reason.
 */
export function noteEmpty(why: string | undefined): boolean {
  const lane = lanes.getStore();
  lane?.runtime?.idle(why);
  return (lane?.empty?.(why) ?? false) || lane?.runtime !== undefined;
}

/**
 * Where this task's project keeps its Run folders (`<root>/<repo>/runs/<id>`); undefined: under the
 * Runner's state. A project's repository is never kept here: the project's own folder is the store.
 */
export const laneRoot = () => lanes.getStore()?.root;

/** The state folder of `lane` for a role whose state is `base`. */
export const laneDir = (base: string, lane: number) =>
  lane === 0 ? base : join(base, "lanes", String(lane));

/** The role's own state folder of a lane's folder (where its Git mirrors were, before they were retired). */
export function laneBase(state: string): string {
  const p = dirname(state);
  return basename(p) === "lanes" ? dirname(p) : state;
}
