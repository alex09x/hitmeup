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

import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { activity } from "@hitmeup/proto";
import { at } from "./json.ts";
import type { RunnerConfig } from "./runner-config.ts";
import { type DropOptions, dropCopies } from "./runner-drop.ts";
import type { Git } from "./runner-git.ts";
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

/** Where the Runner keeps its own index files for Run `id` (not in the Run's folder). */
export const indexPath = (state: string, id: string, name: string) =>
  join(state, "index", `${id.toLowerCase()}.${name}`);

/** Take away what Run `handoff` left on this machine. */
export async function clean(
  git: Git,
  cfg: Pick<RunnerConfig, "repos">,
  state: string,
  handoff: unknown,
  drop: DropOptions = {},
): Promise<void> {
  const [id, repo] = [str(handoff, "run", "id"), str(handoff, "repo", "name")];
  // The Run's hold on its commit in the store (a store that is gone holds nothing).
  try {
    await git.drop(storeOf(cfg, repo), id);
  } catch {
    // Nothing to let go of.
  }
  const dir = runDir(state, repo, id);
  // The copies on the build nodes go first, while the folder still exists.
  for (const tree of checkoutsIn(dir)) await dropCopies(tree, drop);
  // What a program left there that cannot be removed is no fault of the
  // settled Run (Rust ignores these errors too).
  discard(dir);
  for (const name of ["ws", "check", "review", "shape", "merge-output", "marks"]) {
    discard(indexPath(state, id, name));
  }
}

/**
 * The checkouts directly inside a Run folder: subfolders with a `.git` entry
 * (file or directory). `tree`, the agent's checkout, is always included.
 */
export function checkoutsIn(dir: string): string[] {
  const names = new Set<string>(["tree"]);
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && existsSync(join(dir, e.name, ".git"))) names.add(e.name);
    }
  } catch {
    // No folder, no other checkouts.
  }
  return [...names].sort().map((n) => join(dir, n));
}

/** A folder an invocation is done with; a program left behind may still hold it. */
export function discard(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // No fault of the finished work.
  }
}
