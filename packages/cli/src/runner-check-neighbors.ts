/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The neighbor tests of a change: for each changed source file that is not a
// test, the test files of the same package (packages/X/test or tests) whose
// names match the module by name. A pure function over the changed paths and
// the file list of the exported tree. The Runner adds at most NEIGHBOR_LIMIT
// of them (by path) to the one run of a check that names the changed paths and
// reports the others as skipped for size.

import { readdirSync } from "node:fs";
import { join } from "node:path";

/** The most neighbor tests one check run takes. */
export const NEIGHBOR_LIMIT = 20;

const SOURCE = /\.[cm]?[jt]sx?$/;
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const PACKAGE = /^(packages\/[^/]+)\/(.+)$/;
const TEST_DIR = /^(test|tests)\//;

/** Words of a module name that tell nothing: a test of `index` is not a neighbor of every index. */
const WEAK = new Set(["index", "main", "types", "type", "util", "utils"]);

/** The words a test name may hold for a source file: its stem, or its last dash-separated word. */
function needles(path: string): string[] {
  const base = path.slice(path.lastIndexOf("/") + 1).replace(SOURCE, "");
  const last = base.slice(base.lastIndexOf("-") + 1);
  return [...new Set([base, last])].filter((w) => w.length >= 3 && !WEAK.has(w));
}

/** The neighbor test files, sorted by path, of the changed non-test source files that exist in `files`. */
export function neighborTests(changed: string[], files: string[]): string[] {
  const have = new Set(files);
  const out = new Set<string>();
  for (const path of changed) {
    const m = PACKAGE.exec(path);
    if (!m || !have.has(path) || !SOURCE.test(path)) continue;
    const pkg = m[1] as string;
    const rest = m[2] as string;
    if (TEST_DIR.test(rest) || TEST_FILE.test(path)) continue;
    const words = needles(path);
    for (const f of files) {
      if (!f.startsWith(`${pkg}/`) || !TEST_FILE.test(f)) continue;
      if (!TEST_DIR.test(f.slice(pkg.length + 1))) continue;
      const name = f.slice(f.lastIndexOf("/") + 1);
      if (words.some((w) => name.includes(w))) out.add(f);
    }
  }
  return [...out].sort();
}

export interface Expanded {
  /** The changed paths, then the neighbor tests taken, without repeats. */
  paths: string[];
  /** The neighbor tests left out because of the limit. */
  skipped: string[];
}

/** The changed paths plus at most `limit` neighbor tests (first by path); the rest are `skipped`. */
export function withNeighbors(
  changed: string[],
  files: string[],
  limit: number = NEIGHBOR_LIMIT,
): Expanded {
  const seen = new Set(changed);
  const extra = neighborTests(changed, files).filter((f) => !seen.has(f));
  return { paths: [...seen, ...extra.slice(0, limit)], skipped: extra.slice(limit) };
}

/** What the check's tail says about the neighbor tests it did not take. */
export function skippedNote(skipped: string[]): string {
  return `Neighbor tests skipped for size (limit ${NEIGHBOR_LIMIT}): ${skipped.join(" ")}`;
}

/** Every file under `dir`, as paths relative to it with `/`, sorted; `.git` and `node_modules` left out. */
export function listFiles(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    if (e.name === ".git" || e.name === "node_modules") continue;
    const p = rel === "" ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...listFiles(dir, p));
    else out.push(p);
  }
  return out.sort();
}
