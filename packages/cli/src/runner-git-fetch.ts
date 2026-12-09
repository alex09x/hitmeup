/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The fetching parts of the Runner's git (runner-git.ts): the base branch,
// the commit a fix starts from, and the Runs an earlier mirror kept.

import type { Git } from "./runner-git.ts";
import { randomHex } from "./runner-state.ts";
import { isStore } from "./runner-store.ts";

/**
 * The commit of branch `base` now. A store that is the project's own
 * repository (a local path) holds it. Otherwise it is fetched from the
 * folder's `origin` (else from `url`) into the remote-tracking ref
 * `refs/remotes/origin/<base>`: a branch of the folder, checked out or
 * not, never moves, and nothing is written to the remote.
 */
export async function baseCommit(
  git: Git,
  mirror: string,
  url: string,
  base: string,
): Promise<string> {
  if (isStore(mirror, url)) return git.commit(mirror, `refs/heads/${base}`);
  const remote = (await git.hasOrigin(mirror)) ? "origin" : undefined;
  // Each fetch has a ref of its own: a Run beside it cannot move it first.
  const own = `refs/hmu/fetch/${randomHex(8)}`;
  const wanted = [`+refs/heads/${base}:${own}`];
  if (remote !== undefined) wanted.push(`+refs/heads/${base}:refs/remotes/origin/${base}`);
  await git.ok(mirror, [
    "fetch",
    "--no-tags",
    "--no-write-fetch-head",
    "--quiet",
    "--",
    remote ?? url,
    ...wanted,
  ]);
  try {
    return await git.commit(mirror, own);
  } finally {
    await git.ok(mirror, ["update-ref", "-d", "--", own]).catch(() => {});
  }
}

/**
 * Check that `ref` of `url` is at `sha`. Where `url` is the store itself it
 * already holds the ref; any other address is fetched from.
 */
export async function checkCommit(
  git: Git,
  mirror: string,
  url: string,
  ref: string,
  sha: string,
): Promise<void> {
  const local = isStore(mirror, url) ? ref : `refs/hmu/prev/${sha}`;
  if (local !== ref)
    await git.ok(mirror, [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--quiet",
      "--",
      url,
      `+${ref}:${local}`,
    ]);
  const at = await git.commit(mirror, local);
  if (at !== sha) throw new Error(`${ref} is at ${at}, not at ${sha}`);
}

/** Take the kept Runs (`refs/hmu/run/*`) of the mirror `old` into `store`. */
export async function adoptRuns(git: Git, store: string, old: string): Promise<void> {
  await git.ok(store, [
    "fetch",
    "--no-tags",
    "--no-write-fetch-head",
    "--quiet",
    "--",
    old,
    "+refs/hmu/run/*:refs/hmu/run/*",
  ]);
}
