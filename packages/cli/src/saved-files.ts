/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The files a Run without a checkout wrote (no Rust counterpart): every file
// of its folder with its content hash, but the folders it only reads; and of a
// folder the Run filled for its agent and the agent may write in (a shape
// Run's copy of the repository), only what differs from the listing made when
// it was filled: a written, changed or deleted file.

import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { z } from "zod";

/** One saved file: its path and the SHA-256 of its content (null: deleted). */
export const SavedFile = z.object({ path: z.string().min(1), sha256: z.string().nullable() });
export type SavedFile = z.infer<typeof SavedFile>;

/** The SHA-256 of the file at `path` (a link: of its target); null when there is none. */
export function hashOf(path: string): string | null {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    return null;
  }
  const h = createHash("sha256");
  if (st.isSymbolicLink()) h.update(`link:${readlinkSync(path)}`);
  else if (st.isFile()) h.update(readFileSync(path));
  else return null;
  return h.digest("hex");
}

/** Every file under `dir`, relative to it, but `skip` (relative names). */
export function filesUnder(dir: string, skip: string[] = []): string[] {
  const out: string[] = [];
  const walk = (at: string) => {
    for (const e of readdirSync(at, { withFileTypes: true })) {
      const full = join(at, e.name);
      const rel = relative(dir, full);
      if (skip.includes(rel)) continue;
      if (e.isDirectory()) walk(full);
      else out.push(rel.split(sep).join("/"));
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.sort();
}

/** `paths` under `root` with their hashes. */
export const hashed = (root: string, paths: string[]): SavedFile[] =>
  paths.map((path) => ({ path, sha256: hashOf(join(root, path)) }));

/** The listing, beside folder `dir` (relative to a Run's folder), of its files as they were made. */
export const baselineOf = (dir: string): string => `${dir}.files.json`;

/** Note the files of folder `dir` of Run folder `folder` as they are now, with their hashes. */
export function writeBaseline(folder: string, dir: string): void {
  const files = hashed(join(folder, dir), filesUnder(join(folder, dir)));
  writeFileSync(join(folder, baselineOf(dir)), JSON.stringify(files));
}

/** The files of folder `dir` of `folder` that differ from its listing: written, changed, or deleted (null). */
function differing(folder: string, dir: string): SavedFile[] {
  const now = hashed(join(folder, dir), filesUnder(join(folder, dir)));
  const under = (f: SavedFile) => ({ path: `${dir}/${f.path}`, sha256: f.sha256 });
  let was: Map<string, string | null>;
  try {
    const text = readFileSync(join(folder, baselineOf(dir)), "utf8");
    was = new Map(
      z
        .array(SavedFile)
        .parse(JSON.parse(text))
        .map((f) => [f.path, f.sha256]),
    );
  } catch {
    // Without its listing nothing tells what the Run wrote: every file is saved work.
    return now.map(under);
  }
  const is = new Set(now.map((f) => f.path));
  const gone = [...was.keys()].filter((p) => !is.has(p)).map((path) => ({ path, sha256: null }));
  const changed = now.filter((f) => !was.has(f.path) || was.get(f.path) !== f.sha256);
  return [...changed, ...gone].map(under);
}

/** What a Run without a checkout wrote in `folder`: every file but `skip`, and what differs in each of `baselines`. */
export function writtenFiles(
  folder: string,
  skip: string[] = [],
  baselines: string[] = [],
): SavedFile[] {
  const own = hashed(folder, filesUnder(folder, [...skip, ...baselines]));
  const all = [...own, ...baselines.flatMap((b) => differing(folder, b))];
  // In the order of the code units, as filesUnder sorts.
  return all.sort((a, b) => Number(a.path > b.path) - Number(a.path < b.path));
}
