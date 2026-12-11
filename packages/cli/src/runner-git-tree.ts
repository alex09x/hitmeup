/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The folders of a Run made from the store (a part of runner-git.ts).
// A Run's folder is a checkout of one commit and, for a commit, a repository
// of its own: it reads the store's objects through `objects/info/alternates`
// and writes its own. It is not a worktree of the store: a worktree shares the
// store's configuration and hooks, and a Run could change them. Whatever a Run
// does with git in its folder stays in the folder.

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Git, Tree } from "./runner-git.ts";

/** Make `tree.dir` (new) a plain copy of the files of `sha`, with no repository in it. */
export async function copyTree(git: Git, mirror: string, tree: Tree, sha: string): Promise<void> {
  mkdirSync(dirname(tree.index), { recursive: true });
  rmSync(tree.index, { force: true });
  mkdirSync(tree.dir, { recursive: true });
  await git.at(mirror, tree, ["read-tree", "--end-of-options", sha]);
  await git.at(mirror, tree, ["checkout-index", "--all", "--force"]);
}

/** Make `tree.dir` (new) a checkout of `sha`: a repository of its own for a commit, a plain copy of a tree. */
export async function exportTree(git: Git, mirror: string, tree: Tree, sha: string): Promise<void> {
  await copyTree(git, mirror, tree, sha);
  if (!(await git.isCommit(mirror, sha))) return;
  const own = join(tree.dir, ".git");
  await git.plain(tree.dir, ["init", "--quiet"]);
  mkdirSync(join(own, "objects", "info"), { recursive: true });
  writeFileSync(join(own, "objects", "info", "alternates"), `${resolve(mirror, "objects")}\n`);
  await git.ok(own, ["update-ref", "--no-deref", "HEAD", sha]);
  const mine = { dir: tree.dir, index: join(own, "index") };
  await git.at(own, mine, ["read-tree", "--end-of-options", sha]);
  // Its stat data in the index; a failure only leaves `git status` to look again.
  await git.run(tree.dir, [own, mine], ["update-index", "-q", "--refresh"]);
}

/** Give the agent a repository of its own in `dir`, with one commit of what is there. */
export async function scratchRepo(git: Git, dir: string): Promise<void> {
  // A checkout of a commit is a repository already: its HEAD is where it starts.
  if (existsSync(join(dir, ".git"))) return;
  await git.plain(dir, ["init", "--quiet"]);
  await git.plain(dir, ["add", "--all"]);
  await git.plain(dir, ["commit", "--quiet", "--allow-empty", "-m", "where this Run starts"]);
}

/** The message of HEAD in the checkout `dir`; undefined when it is not a repository or HEAD cannot be read. */
export async function headMessage(git: Git, dir: string): Promise<string | undefined> {
  if (!existsSync(join(dir, ".git"))) return undefined;
  try {
    return await git.plain(dir, ["show", "-s", "--format=%B", "HEAD", "--"]);
  } catch {
    return undefined;
  }
}

/** The commit HEAD names in the checkout `dir`; undefined when it cannot be read. */
export async function headCommit(git: Git, dir: string): Promise<string | undefined> {
  if (!existsSync(join(dir, ".git"))) return undefined;
  try {
    return await git.plain(dir, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"]);
  } catch {
    return undefined;
  }
}

/** True when HEAD of `dir` is `start` or built on it: not a replacement of it (an amend). */
export async function builtOn(git: Git, dir: string, start: string | undefined): Promise<boolean> {
  if (start === undefined) return false;
  try {
    await git.plain(dir, ["merge-base", "--is-ancestor", start, "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Take the files of `tree.dir` as a commit on top of `parent`; undefined when nothing differs.
 * With `amended` (the agent changed the message of its HEAD) an unchanged tree still gives a commit.
 */
export async function snapshotTree(
  git: Git,
  mirror: string,
  tree: Tree,
  parent: string,
  message: string,
  amended = false,
): Promise<string | undefined> {
  await git.at(mirror, tree, ["read-tree", "--end-of-options", parent]);
  await git.at(mirror, tree, ["add", "--all"]);
  const files = await git.at(mirror, tree, ["write-tree"]);
  const before = await git.ok(mirror, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${parent}^{tree}`,
  ]);
  if (files === before && !amended) return undefined;
  return git.ok(mirror, ["commit-tree", files, "-p", parent, "-m", message]);
}
