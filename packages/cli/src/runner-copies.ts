/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The copies a Run leaves on a machine: every folder under the Run folder
// that holds a `.git` entry or is named `tree`, at any depth, found through
// links too. The end-of-run command is called for each one of them.

import { type Dirent, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** A folder that could not be read or a path that could not be resolved. */
export type ScanError = { path: string; reason: string };

export type Scan = {
  /** Real paths of the copies, sorted. */
  copies: string[];
  errors: ScanError[];
};

/**
 * The error codes of a path that leads nowhere: a dangling link, not a failure.
 * ELOOP is not one of them: a link that leads to itself cannot be resolved.
 */
const GONE = new Set(["ENOENT", "ENOTDIR"]);

const codeOf = (e: unknown): string | undefined => (e as { code?: string } | null)?.code;
const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** `path` and every folder above it. */
function withAncestors(path: string, into: Set<string>): void {
  let cur = path;
  for (;;) {
    into.add(cur);
    const up = dirname(cur);
    if (up === cur) return;
    cur = up;
  }
}

/** The real path of `path`, or `path` itself when it cannot be resolved. */
const realOr = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Whether `dir` has a `.git` entry (file, folder or link); throws for a reason other than absence. */
function hasGit(dir: string): boolean {
  try {
    lstatSync(join(dir, ".git"));
    return true;
  } catch (e) {
    if (GONE.has(codeOf(e) ?? "")) return false;
    throw e;
  }
}

/** The folders above the Run folder, by its real path and by where it lies. */
function ancestorsOf(runFolder: string, real: string): Set<string> {
  const out = new Set<string>();
  withAncestors(dirname(real), out);
  withAncestors(realOr(dirname(resolve(runFolder))), out);
  return out;
}

/**
 * Find the copies under `runFolder`. No fixed depth and no folder limit; links
 * are followed; a set of real paths guarantees the walk ends and that a copy
 * reached by two ways counts once. A copy is not entered. A link to a folder
 * above the Run folder is skipped, a dangling link holds nothing. With `self`
 * (a scope folder inside the Run folder) the folder itself is a copy when it
 * holds a `.git` entry or is named `tree`.
 */
export function findCopies(runFolder: string, opts: { self?: boolean } = {}): Scan {
  const copies: string[] = [];
  const errors: ScanError[] = [];
  let root: string;
  try {
    root = realpathSync(runFolder);
    if (!statSync(root).isDirectory()) return { copies, errors };
  } catch (e) {
    if (!GONE.has(codeOf(e) ?? "")) errors.push({ path: runFolder, reason: reasonOf(e) });
    return { copies, errors };
  }
  if (opts.self === true) {
    try {
      if (basename(resolve(runFolder)) === "tree" || basename(root) === "tree" || hasGit(root))
        return { copies: [root], errors };
    } catch (e) {
      return { copies, errors: [{ path: root, reason: reasonOf(e) }] };
    }
  }
  const above = ancestorsOf(runFolder, root);
  const seen = new Set<string>([root]);
  const stack = [root];
  for (let dir = stack.pop(); dir !== undefined; dir = stack.pop()) {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      errors.push({ path: dir, reason: reasonOf(e) });
      continue;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      let real = path;
      if (entry.isSymbolicLink()) {
        try {
          real = realpathSync(path);
          if (!statSync(real).isDirectory()) continue;
        } catch (e) {
          if (!GONE.has(codeOf(e) ?? "")) errors.push({ path, reason: reasonOf(e) });
          continue;
        }
        if (above.has(real)) continue;
      } else if (!entry.isDirectory()) {
        continue;
      }
      if (seen.has(real)) continue;
      seen.add(real);
      try {
        if (entry.name === "tree" || basename(real) === "tree" || hasGit(real)) copies.push(real);
        else stack.push(real);
      } catch (e) {
        errors.push({ path: real, reason: reasonOf(e) });
      }
    }
  }
  // The agent's own `tree` first, then the rest by path.
  const first = join(root, "tree");
  const rest = copies.filter((c) => c !== first).sort();
  return { copies: copies.includes(first) ? [first, ...rest] : rest, errors };
}
