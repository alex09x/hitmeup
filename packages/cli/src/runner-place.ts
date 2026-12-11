/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Where a Run's files are, and how its activity is reported
// (crates/hmu/src/runner_place.rs).

import { rmSync } from "node:fs";
import { join } from "node:path";
import { activity } from "@hitmeup/proto";
import { at } from "./json.ts";
import type { RunnerConfig } from "./runner-config.ts";
import { findCopies } from "./runner-copies.ts";
import { type EndCommandOptions, runEndCommands } from "./runner-end-command.ts";
import type { Git } from "./runner-git.ts";
import { removeRun } from "./runner-remove.ts";
import { storeOf } from "./runner-store.ts";
import { laneRoot } from "./worker-lanes.ts";

/** Where a Run's activity goes: the source once, then entries. */
export type Activity = (source: activity.Source | undefined, entries: activity.Entry[]) => void;

/** The reports for `entries`, in order: a burst goes in parts one report takes. */
export function parts(source: activity.Source | undefined, entries: activity.Entry[]) {
  const out: [activity.Source | undefined, activity.Entry[]][] =
    source !== undefined ? [[source, []]] : [];
  const room = activity.REPORT_BYTES - 16 * 1024;
  let part: activity.Entry[] = [];
  let size = 0;
  for (const e of entries) {
    const n = Buffer.byteLength(JSON.stringify(e)) + 1;
    if (part.length > 0 && (part.length === activity.MAX_BATCH || size + n > room)) {
      out.push([undefined, part]);
      part = [];
      size = 0;
    }
    size += n;
    part.push(e);
  }
  if (part.length > 0) out.push([undefined, part]);
  return out;
}

export const str = (v: unknown, ...path: string[]) => {
  const x = path.reduce<unknown>((o, k) => at(o, k), v);
  return typeof x === "string" ? x : "";
};
export const isObj = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The folder of Run `id` of repository `repo`: all that what it runs may write. */
export function runDir(state: string, repo: string, id: string): string {
  const root = laneRoot();
  const lower = id.toLowerCase();
  return root !== undefined ? join(root, repo, "runs", lower) : join(state, "work", lower);
}

/** The root that holds Run folders: the lane root, else the Runner's work folder. */
export const runsRoot = (state: string): string => laneRoot() ?? join(state, "work");

/** Where the Runner keeps its own index files for Run `id` (not in the Run's folder). */
export const indexPath = (state: string, id: string, name: string) =>
  join(state, "index", `${id.toLowerCase()}.${name}`);

/** Take away what Run `handoff` left on this machine. */
export async function clean(
  git: Git,
  cfg: Pick<RunnerConfig, "repos">,
  state: string,
  handoff: unknown,
  end: EndCommandOptions = {},
): Promise<void> {
  const [id, repo] = [str(handoff, "run", "id"), str(handoff, "repo", "name")];
  // The Run's hold on its commit in the store (a store that is gone holds nothing).
  try {
    await git.drop(storeOf(cfg, repo), id);
  } catch {
    // Nothing to let go of.
  }
  const dir = runDir(state, repo, id);
  // The owner's end-of-run commands go first, once per copy (by real path),
  // while the folder still exists. The scan runs without a command too: a
  // folder that cannot be read keeps the Run.
  const found = findCopies(dir);
  if (end.setting !== undefined) {
    for (const copy of found.copies) await runEndCommands(copy, end);
  }
  const log = end.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  for (const e of found.errors) {
    try {
      log(`end-of-run scan failed for ${e.path}: ${e.reason}`);
    } catch {
      // A log that fails is no fault of the Run.
    }
  }
  // A partial view deletes nothing.
  if (found.errors.length > 0) return;
  // What a program left there that cannot be removed is no fault of the
  // settled Run (Rust ignores these errors too).
  removeRun(dir, runsRoot(state));
  for (const name of ["ws", "check", "review", "shape", "lead", "merge-output", "marks"]) {
    discard(indexPath(state, id, name));
  }
}

/** A folder an invocation is done with; a program left behind may still hold it. */
export function discard(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // No fault of the finished work.
  }
}
