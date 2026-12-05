/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The guard of the drain files: a short lock (`guard` in the worker's state
// folder) held while a worker takes the worker lock and clears its leftovers,
// while `hmu worker drain` reads the lock, the snapshot and the request and
// writes a request, and while leftovers of a dead worker are cleared. So a
// request is never written between a check and a removal of the worker's
// start, and a command that finds the lock held never reads the snapshot of
// an earlier worker: the holder has cleared it before the guard is free.
// Every section is a few file operations; none waits on anything else.

import { lstatSync } from "node:fs";
import { join } from "node:path";
import { tryLock } from "./lock.ts";
import { protectedPath, stateDir } from "./worker-state.ts";

const WAIT_MS = 10_000;

/** True while this process is inside a guarded section (sections are synchronous, so one flag is enough). */
let inside = false;

/**
 * Run `f` holding the guard. Taken again inside a section it is the same
 * section. Without a state folder there is nothing to guard.
 */
export function guarded<T>(config: string, f: () => T): T {
  if (inside) return f();
  const d = stateDir(config);
  try {
    lstatSync(d);
  } catch {
    return f();
  }
  protectedPath(d, true);
  const end = Date.now() + WAIT_MS;
  let held = tryLock(join(d, "guard"));
  while (held === undefined) {
    if (Date.now() > end) throw new Error(`the guard of ${d} stays held by another process`);
    Bun.sleepSync(2);
    held = tryLock(join(d, "guard"));
  }
  inside = true;
  try {
    return f();
  } finally {
    inside = false;
    held.close();
  }
}
