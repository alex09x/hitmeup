/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The merge of a Queue landing, made once. A pass that was stopped after it
// staged its landing commit under a recovery ref, and before the server heard
// of it, leaves that ref. The pass that replays the claim prepares the
// landing again; when the staged commit is the same landing (one commit on
// the same base, with the same message and the merged tree, or the tree of
// the merge with its migrations renumbered), it is taken as it is instead of
// a second landing commit under a second recovery ref.

import type { Git } from "./runner-git.ts";
import { queueMerge } from "./runner-git-merge.ts";

/**
 * The merge of candidate `head` onto `old` with `message` in store `m`: the
 * landing commit a recovery ref under `prefix` already names, else a new
 * merge. Undefined when they conflict (as queueMerge).
 */
export async function stagedMerge(
  git: Git,
  m: string,
  prefix: string,
  old: string,
  head: string,
  scratch: string,
  message: string,
): Promise<string | undefined> {
  const staged = await stagedOn(git, m, prefix, old, message);
  if (staged.length > 0) {
    const tree = await git.mergeTree(m, old, head, scratch);
    const same = tree === undefined ? undefined : await withTree(git, m, staged, tree);
    if (same !== undefined) return same;
  }
  return queueMerge(git, m, old, head, scratch, message);
}

/**
 * The staged commit under `prefix` on `old` with `message` whose tree is
 * `tree` (a merge with its migrations renumbered), if there is one. Asked
 * before the landing commit is written, so a replay writes no second one.
 */
export async function stagedTree(
  git: Git,
  m: string,
  prefix: string,
  old: string,
  message: string,
  tree: string,
): Promise<string | undefined> {
  const staged = await stagedOn(git, m, prefix, old, message);
  return staged.length === 0 ? undefined : withTree(git, m, staged, tree);
}

/** The first of the commits `staged` whose tree is `tree`. */
async function withTree(
  git: Git,
  m: string,
  staged: string[],
  tree: string,
): Promise<string | undefined> {
  for (const sha of staged)
    if (tree === (await git.ok(m, ["rev-parse", `${sha}^{tree}`]))) return sha;
  return undefined;
}

/** The commits recovery refs under `prefix` name that have the one parent `old` and the message `message`. */
async function stagedOn(
  git: Git,
  m: string,
  prefix: string,
  old: string,
  message: string,
): Promise<string[]> {
  const listed = await git.ok(m, ["for-each-ref", "--format=%(refname) %(objectname)", prefix]);
  const out: string[] = [];
  for (const row of listed.split("\n")) {
    const [ref, sha] = row.split(" ");
    if (ref === undefined || sha === undefined || ref !== `${prefix}${sha}`) continue;
    const shape = await git.ok(m, ["show", "-s", "--format=%P%n%B", sha, "--"]);
    if (shape === `${old}\n${message}`.trim()) out.push(sha);
  }
  return out;
}
