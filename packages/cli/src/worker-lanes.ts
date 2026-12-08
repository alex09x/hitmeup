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

interface Lane {
  lane: number;
  /** `<worktrees>/<project>` of the machine owner's routing file, when set. */
  root?: string;
  /** Called with the id of the Run or Ticket this lane works on now, or undefined when it has none. */
  named?: (id: string | undefined) => void;
}

const lanes = new AsyncLocalStorage<Lane>();

/** Run `f` in lane `l`. */
export const inLane = <T>(l: Lane, f: () => Promise<T>): Promise<T> => lanes.run(l, f);

/** The lane of this task; 0 outside the worker. */
export const currentLane = () => lanes.getStore()?.lane ?? 0;

/** Tell the worker which Run or Ticket this lane works on now (undefined: none); a no-op outside the worker. */
export const noteWork = (id: string | undefined): void => lanes.getStore()?.named?.(id);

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
