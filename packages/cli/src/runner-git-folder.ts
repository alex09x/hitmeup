/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the Queue does with a project's working folder around a landing (no
// Rust counterpart).
// - The base is pushed to the folder's own `origin` (the address the owner
//   cloned from, with the owner's credentials), else to the project's address.
// - After the landing the folder's base branch follows it, but only when the
//   folder has nothing uncommitted. When it has, the folder is left exactly
//   as it is (no file, no index, no branch is touched) and a note says so.
// Every git command here runs with the Runner's configuration (no hooks, no
// file monitor) and takes no optional locks, so reading the folder does not
// rewrite its index.

import { realpathSync } from "node:fs";
import type { Git } from "./runner-git.ts";
import { isStore } from "./runner-store.ts";

/**
 * Where the base of the project is pushed to: the address the folder's `origin`
 * is fetched from, else the project's address itself. It is the address the
 * base was fetched and checked from, not the name `origin`, which a configured
 * push address (`remote.origin.pushurl`) could point at another repository.
 */
export async function landingRemote(git: Git, store: string, url: string): Promise<string> {
  if (isStore(store, url)) return url;
  return (await git.originFetchUrl(store)) ?? url;
}

const short = (sha: string) => sha.slice(0, 12);

/** git in the folder itself, reading only: the exit state and its output. */
async function inFolder(git: Git, folder: string, list: string[]) {
  return git.run(folder, undefined, ["--no-optional-locks", ...list]);
}

/** The branches other work trees of the repository have checked out, by their paths. */
async function checkedOutElsewhere(git: Git, folder: string, ref: string): Promise<boolean> {
  const done = await inFolder(git, folder, ["worktree", "list", "--porcelain"]);
  if (!done.ok()) return false;
  const mine = realpathSync(folder);
  let path = "";
  for (const l of done.out.split("\n")) {
    if (l.startsWith("worktree ")) path = l.slice("worktree ".length);
    else if (l === `branch ${ref}`) {
      try {
        if (realpathSync(path) !== mine) return true;
      } catch {
        return true;
      }
    }
  }
  return false;
}

/**
 * Move branch `branch` of the working folder to the landed commit `head`.
 * Undefined when it moved (or already was there, or the folder has no such
 * branch); else the note that says why the folder was left as it is.
 */
export async function followLanding(
  git: Git,
  folder: string,
  branch: string,
  head: string,
): Promise<string | undefined> {
  const ref = `refs/heads/${branch}`;
  const left = (why: string) => `The working folder was left as it is: ${why}`;
  const status = await inFolder(git, folder, [
    "status",
    "--porcelain=v1",
    "--untracked-files=normal",
  ]);
  if (!status.ok()) return left(`its state could not be read (${status.why("git status")}).`);
  if (status.out.trim() !== "")
    return left(
      `it has uncommitted changes, so its ${branch} branch was not moved to ${short(head)}.`,
    );
  const tip = await inFolder(git, folder, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (!tip.ok()) return undefined;
  const at = tip.out.trim();
  if (at === head) return undefined;
  const ahead = await inFolder(git, folder, ["merge-base", "--is-ancestor", at, head]);
  if (!ahead.ok())
    return left(
      `its ${branch} branch has commits of its own that ${short(head)} does not contain, so it was not moved.`,
    );
  if (await checkedOutElsewhere(git, folder, ref))
    return left(`its ${branch} branch is checked out in another work tree, so it was not moved.`);
  const head0 = await inFolder(git, folder, ["symbolic-ref", "--quiet", "HEAD"]);
  const moved =
    head0.ok() && head0.out.trim() === ref
      ? await git.run(folder, undefined, ["merge", "--ff-only", "--quiet", "--no-stat", head])
      : await git.run(folder, undefined, ["update-ref", "--no-deref", "--", ref, head, at]);
  if (!moved.ok())
    return left(`its ${branch} branch could not be moved to ${short(head)} (${moved.why("git")}).`);
  return undefined;
}
