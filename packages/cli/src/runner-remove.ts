/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Removing a Run folder whole. A link in it (or the Run folder itself, when it
// is a link) is only unlinked; its target goes too when the target's real path
// lies inside the root that holds Run folders. Nothing outside it is deleted.

import {
  type Dirent,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";

const realOr = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** Whether `inner` lies strictly inside `outer` (both real paths). */
const inside = (inner: string, outer: string): boolean => inner.startsWith(outer + sep);

/**
 * The real folders that links inside `start` lead to, reached through links
 * too, that lie inside `root` and are neither the Run folder nor above it.
 */
function linkTargets(start: string, root: string, runReal: string): string[] {
  const found = new Set<string>();
  const seen = new Set<string>([start]);
  const stack = [start];
  for (let dir = stack.pop(); dir !== undefined; dir = stack.pop()) {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const path = join(dir, e.name);
      let real = path;
      if (e.isSymbolicLink()) {
        real = realOr(path);
        if (!inside(real, root)) continue;
        if (real === runReal || inside(runReal, real)) continue;
        if (!isDir(real)) {
          // A file target goes too when it lies in the root; nothing to walk.
          if (existsSync(real)) found.add(real);
          continue;
        }
        found.add(real);
      } else if (!e.isDirectory()) {
        continue;
      }
      if (seen.has(real)) continue;
      seen.add(real);
      stack.push(real);
    }
  }
  return [...found];
}

function remove(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // What a program left there that cannot be removed is no fault of the Run.
  }
}

/**
 * Remove the Run folder `dir` whole; `root` holds the Run folders. A link
 * target that is, lies in or holds one of `spare` is only unlinked (a scope
 * ended while its Run runs spares the rest of the Run folder). Never throws.
 */
export function removeRun(dir: string, root: string, spare: string[] = []): void {
  const rootReal = realOr(root);
  let isLink: boolean;
  try {
    isLink = lstatSync(dir).isSymbolicLink();
  } catch {
    return;
  }
  const real = realOr(dir);
  // Behind the Run folder's own link only what lies in the root is ours.
  // A link to a folder that holds the link itself would take its neighbours too.
  const place = realOr(dirname(dir));
  const ours =
    isDir(real) && (!isLink || (inside(real, rootReal) && real !== place && !inside(place, real)));
  const targets = new Set<string>(ours ? linkTargets(real, rootReal, real) : []);
  if (isLink) {
    try {
      unlinkSync(dir);
    } catch {
      // Left as it is.
    }
    if (ours) targets.add(real);
  } else {
    remove(dir);
  }
  const spared = spare.map(realOr);
  for (const t of targets) {
    if (spared.some((s) => t === s || inside(t, s) || inside(s, t))) continue;
    remove(t);
  }
}
