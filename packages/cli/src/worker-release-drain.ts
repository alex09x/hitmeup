/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The bounded drain of the group release lane (no Rust counterpart). The lane
// has a Stop of its own that follows the worker's, like the other group lanes
// (worker-group-lane.ts), but a drain does not end the release agent at once:
// no new group and no new claim starts, and the agent that runs gets a grace.
// An agent that ends inside it is reported as usual. When the grace ends the
// agent is cancelled (the chat run's cancel), waited for at most the cancel
// wait, and one interrupted report is sent, bounded by the report request.
// A hard stop (SIGTERM) cancels the agent at once, with the same cancel wait
// and report bound. Every await after the drain began is raced against the
// sum, so the lane returns by then whatever hangs; a hung agent is dropped.
// What the lane let go of stays in its record (worker-release-record.ts).

import { laneStop, type Stop } from "./host-stop.ts";
import { memoryRecords, type RecordStore } from "./worker-release-record.ts";

/** The bounds of a release lane's drain (ms). */
export interface ReleaseBounds {
  /** How long a running release agent may still run after the drain began. */
  graceMs: number;
  /** How long the cancelled agent is waited for. */
  cancelWaitMs: number;
  /** How long the one interrupted report may take. */
  reportMs: number;
}

/** The release agent's grace on a drain: 2 minutes. */
export const RELEASE_GRACE_MS = 2 * 60_000;
/** How long a cancelled release agent is waited for: 10 s. */
export const RELEASE_CANCEL_WAIT_MS = 10_000;
/** The bound of the interrupted report, sent once: 10 s. */
export const RELEASE_REPORT_MS = 10_000;

export const RELEASE_BOUNDS: ReleaseBounds = {
  graceMs: RELEASE_GRACE_MS,
  cancelWaitMs: RELEASE_CANCEL_WAIT_MS,
  reportMs: RELEASE_REPORT_MS,
};

/** What a race gives when the lane's bound came first. */
export const CUT = Symbol("cut");
export type Cut = typeof CUT;

export interface ReleaseLane {
  readonly bounds: ReleaseBounds;
  readonly records: RecordStore;
  /** Whether no new group and no new claim may start: the worker drains or stopped. */
  noNew(): boolean;
  /** What cut the lane off, once a drain or a stop began. */
  cause(): "drain" | "stop" | undefined;
  /** The agent's cancel: when the grace after a drain ends, or at once on a stop. */
  readonly cancel: Promise<string>;
  /** Whether the agent was cancelled. */
  cancelled(): boolean;
  /** `p`, or CUT as soon as a drain or a stop begins. */
  untilCut<T>(p: Promise<T>): Promise<T | Cut>;
  /** The agent `p`, or CUT once the cancel wait after its cancel passed (or the lane's bound). */
  agent<T>(p: Promise<T>): Promise<T | Cut>;
  /** `p`, or CUT once the lane's bound passed (none before a drain or a stop). */
  bounded<T>(p: Promise<T>): Promise<T | Cut>;
  /** Name the group the lane holds ("PROJECT GROUP"), or none. */
  name(id: string | undefined): void;
  /** The lane ended: it follows the worker no more. */
  end(): void;
}

/** A promise and its resolver. */
function signal<T>(): [Promise<T>, (v: T) => void] {
  let resolve: (v: T) => void = () => {};
  const p = new Promise<T>((r) => {
    resolve = r;
  });
  return [p, resolve];
}

/** `p` against `stops`: what `p` gives, or CUT. A late failure of `p` is not waited for. */
function race<T>(p: Promise<T>, ...stops: Promise<unknown>[]): Promise<T | Cut> {
  p.catch(() => {});
  return Promise.race([p, ...stops.map((s) => s.then((): Cut => CUT))]);
}

/** The release lane of the worker `stop` (none: one that never drains). */
export function releaseLane(
  stop: Stop | undefined,
  bounds: ReleaseBounds = RELEASE_BOUNDS,
  records: RecordStore = memoryRecords(),
  named: (id: string | undefined) => void = () => {},
): ReleaseLane {
  // A drain "preserves" this lane: what it lets go of is kept in its record.
  const [own, unlink] = stop === undefined ? [undefined, () => {}] : laneStop(stop, "preserve");
  const timers: ReturnType<typeof setTimeout>[] = [];
  const later = (ms: number, f: () => void) => {
    const t = setTimeout(f, ms);
    (t as { unref?: () => void }).unref?.();
    timers.push(t);
  };
  let cause: "drain" | "stop" | undefined;
  let cancelledAt: number | undefined;
  let deadline = Number.POSITIVE_INFINITY;
  const [began, begin] = signal<void>();
  const [cancel, sayCancel] = signal<string>();
  const [waited, endWait] = signal<void>();
  const [over, endAll] = signal<void>();
  const until = (at: number) => {
    if (at >= deadline) return;
    deadline = at;
    later(Math.max(0, at - Date.now()), endAll);
  };
  const doCancel = (why: string) => {
    if (cancelledAt !== undefined) return;
    cancelledAt = Date.now();
    sayCancel(why);
    later(bounds.cancelWaitMs, endWait);
  };
  const offDrain = own?.onDrain(() => {
    if (cause !== undefined) return;
    cause = "drain";
    begin();
    until(Date.now() + bounds.graceMs + bounds.cancelWaitMs + bounds.reportMs);
    later(bounds.graceMs, () => doCancel("the worker is draining: the release's grace ended"));
  });
  const offStop = own?.onStop(() => {
    cause = "stop";
    begin();
    doCancel("the worker stopped");
    until(Date.now() + bounds.cancelWaitMs + bounds.reportMs);
  });
  return {
    bounds,
    records,
    noNew: () => own?.noNewWork === true,
    cause: () => cause,
    cancel,
    cancelled: () => cancelledAt !== undefined,
    untilCut: (p) => race(p, began),
    agent: (p) => race(p, waited, over),
    bounded: (p) => race(p, over),
    name: named,
    end: () => {
      for (const t of timers) clearTimeout(t);
      offDrain?.();
      offStop?.();
      unlink();
      named(undefined);
    },
  };
}
