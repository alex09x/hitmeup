/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The injected time source (hitmeup-server clock.rs), so tests can move
// time forward. Besides the wall clock and a manual clock, a test process
// can set "now" for a separate hmud through a file (HMUD_TEST_CLOCK).

import { readFileSync } from "node:fs";

/** A source of "now" in unix milliseconds. */
export interface Clock {
  /** Current time, unix ms. */
  nowMs(): number;
  /** For a clock that jumps: called on every jump. The wall clock never calls it. */
  onMove(f: () => void): () => void;
}

const never = () => () => {};

/** The real wall clock. */
export const systemClock: Clock = { nowMs: () => Date.now(), onMove: never };

/** A clock that only moves when told to; for tests. */
export interface ManualClock extends Clock {
  /** Move forward by `ms` milliseconds. */
  advance(ms: number): void;
}

/** A manual clock starting at `nowMs` (the wall clock by default). */
export function manualClock(start: number = Date.now()): ManualClock {
  let now = start;
  const watchers = new Set<() => void>();
  return {
    nowMs: () => now,
    advance(ms: number) {
      now += ms;
      for (const f of watchers) f();
    },
    onMove(f) {
      watchers.add(f);
      return () => watchers.delete(f);
    },
  };
}

/**
 * A clock read from file `path`, which holds unix ms as decimal text: the
 * test process moves it. A file that is missing or does not hold a number
 * yet reads as the wall clock. Polled every `pollMs` to tell watchers of a jump.
 */
export function fileClock(path: string, pollMs = 20): Clock {
  const read = () => {
    try {
      const t = readFileSync(path, "utf8").trim();
      return /^\d+$/.test(t) ? Number(t) : Date.now();
    } catch {
      return Date.now();
    }
  };
  const watchers = new Set<() => void>();
  let last = read();
  let timer: ReturnType<typeof setInterval> | null = null;
  const poll = () => {
    const now = read();
    if (now === last) return;
    last = now;
    for (const f of watchers) f();
  };
  return {
    nowMs: () => {
      last = read();
      return last;
    },
    onMove(f) {
      watchers.add(f);
      timer ??= setInterval(poll, pollMs);
      return () => {
        watchers.delete(f);
        if (watchers.size === 0 && timer !== null) {
          clearInterval(timer);
          timer = null;
        }
      };
    },
  };
}
