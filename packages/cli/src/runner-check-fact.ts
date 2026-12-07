/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The fact of one profile check as the Runner reports it. `argv` stays as
// the profile wrote it: the server compares it with the profile's checks.
// `shown` is the same command line masked as the check's entry title is, but
// whole; `entry` is the number of the check's entry in the Run's list, so a
// page finds it without matching command text. A skipped check had no entry.

import { activity } from "@hitmeup/proto";
import type { Done } from "./runner-exec.ts";

/** What a skipped check's tail says. */
export const SKIPPED_TAIL = "A check before it failed";

/** A check skipped after an earlier one failed. */
export function skippedFact(argv: string[]): Record<string, unknown> {
  return {
    argv,
    shown: activity.shown(argv),
    exit: null,
    secs: 0,
    tail: SKIPPED_TAIL,
    skipped: true,
  };
}

/** A check that ran as entry `entry` of the Run's list and ended as `done`. */
export function ranFact(argv: string[], entry: number, done: Done): Record<string, unknown> {
  return {
    argv,
    entry,
    shown: activity.shown(argv),
    exit: done.stopped === undefined ? (done.exit ?? null) : null,
    secs: Math.round(done.secs * 10) / 10,
    // A failed check keeps more of what it said: the next Run is told it.
    tail: done.stopped ?? done.tail(done.ok() ? 600 : 2000),
  };
}
