/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Git work of a Runner beside the core (crates/hmu/src/runner_git_merge.rs,
// runner_git_review.rs and runner_git_queue.rs): a merge in a trusted index
// when git has no `merge-tree --write-tree`, the changes a reviewer gets,
// and the queue's landing steps.

import { createHash } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { delegation } from "@hitmeup/proto";
import { Git, type PushError } from "./runner-git.ts";
import { reviewBase } from "./runner-review-base.ts";

/** Run git on the mirror with its standard output in file `out`. */
export async function toFile(
  git: Git,
  mirror: string,
  cwd: string,
  list: string[],
  out: string,
  tree?: { dir: string; index: string },
) {
  const fd = openSync(out, "wx");
  try {
    return Git.said(
      await git.run(cwd, tree === undefined ? [mirror] : [mirror, tree], list, fd),
      list,
    );
  } finally {
    closeSync(fd);
  }
}

/** Whether a NUL-separated `ls-files --unmerged` listing has a path changed on one side and deleted on the other. */
export function modifyDelete(listing: Buffer): boolean {
  let previous: Buffer | undefined;
  let stages = 0;
  let start = 0;
  for (let i = 0; i < listing.length; i++) {
    if (listing[i] !== 0) continue;
    const entry = listing.subarray(start, i);
    start = i + 1;
    const tab = entry.indexOf(9);
    if (tab <= 0 || tab + 1 >= entry.length) throw new Error("invalid unmerged listing");
    const path = entry.subarray(tab + 1);
    if (previous === undefined || !path.equals(previous)) {
      if (stages === 3 || stages === 5) return true;
      previous = Buffer.from(path);
      stages = 0;
    }
    const s = entry[tab - 1];
    if (s === 0x31) stages |= 1;
    else if (s === 0x32) stages |= 2;
    else if (s === 0x33) stages |= 4;
    else throw new Error("invalid unmerged listing");
  }
  if (start !== listing.length) throw new Error("invalid unmerged listing");
  return stages === 3 || stages === 5;
}

/** The merge tree of `base` into `head` built path by path; undefined on a conflict. */
export async function mergeByPath(
  git: Git,
  mirror: string,
  base: string,
  head: string,
  scratch: string,
) {
  rmSync(scratch, { recursive: true, force: true });
  const tree = { dir: join(scratch, "tree"), index: join(scratch, "index") };
  mkdirSync(tree.dir, { recursive: true });
  try {
    const from = await git.ok(mirror, ["merge-base", head, base]);
    await git.at(mirror, tree, ["read-tree", "-i", "-m", "--aggressive", from, head, base]);
    const listing = join(scratch, "unmerged");
    await toFile(git, mirror, tree.dir, ["ls-files", "--unmerged", "-z"], listing, tree);
    if (modifyDelete(readFileSync(listing))) return undefined;
    const args = ["merge-index", "-o", "git-merge-one-file", "-a"];
    const done = await git.run(tree.dir, [mirror, tree], args);
    const conflict = [done.out, done.err].some((s) =>
      s.split("\n").some((l) => l.startsWith("ERROR: content conflict")),
    );
    if (!done.ok() && done.stopped === undefined && conflict) return undefined;
    Git.said(done, args);
    return await git.at(mirror, tree, ["write-tree"]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const full = (a: string, b: string) => delegation.sha(a) && delegation.sha(b);

async function diffNames(
  git: Git,
  mirror: string,
  base: string,
  head: string,
  out: string,
  kind: string,
) {
  if (!full(base, head)) throw new Error("Changed paths need full base and candidate commit IDs.");
  const args = [
    "diff",
    kind,
    "-z",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    base,
    head,
    "--",
  ];
  await toFile(git, mirror, join(mirror, ".."), args, out);
}

/** Raw relative paths, NUL-terminated, into `out`. */
export const changedPaths = (git: Git, mirror: string, base: string, head: string, out: string) =>
  diffNames(git, mirror, base, head, out, "--name-only");

/**
 * The largest patch a reviewer is given. The patch is a file beside the
 * reviewer's snapshot, which it reads with its own tools, in parts when it is
 * long; it does not travel in a message. So its bound is not the small one of
 * the evidence in a verdict (12 KiB): with that one about half of the real
 * changes came without a patch, and a snapshot has no Git history to make one
 * from, so the reviewer could not compare the change with its base.
 */
export const REVIEW_PATCH_BYTES = 512 * 1024;

/** The changes a reviewer gets: the paths as JSON lines, and the patch when it is text of at most `max` bytes. */
export async function reviewChanges(
  git: Git,
  mirror: string,
  base: string,
  head: string,
  scope: string,
  max = REVIEW_PATCH_BYTES,
  exact = false,
) {
  // The candidate's own change: from the merge-base, not from the base tip.
  if (!exact) base = await reviewBase(git, mirror, base, head);
  const raw = join(scope, "changed-paths.raw");
  await diffNames(git, mirror, base, head, raw, "--name-status");
  const paths = join(scope, "changed-paths.jsonl");
  const words = readFileSync(raw)
    .toString("latin1")
    .split("\0")
    .filter((w, i, a) => i < a.length - 1 || w !== "");
  const lines: string[] = [];
  for (let i = 0; i < words.length; i += 2) {
    const status = Buffer.from(words[i] as string, "latin1").toString("utf8");
    const pathWord = words[i + 1];
    if (pathWord === undefined) throw new Error("Git omitted a changed path.");
    const bytes = Buffer.from(pathWord, "latin1");
    let path: string | undefined;
    try {
      path = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      path = undefined;
    }
    lines.push(
      JSON.stringify(path !== undefined ? { status, path } : { status, path_bytes: [...bytes] }),
    );
  }
  writeFileSync(paths, lines.map((l) => `${l}\n`).join(""));
  rmSync(raw);
  const patch = join(scope, "candidate.diff");
  const args = [
    "diff",
    "--binary",
    "--full-index",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    base,
    head,
    "--",
  ];
  rmSync(patch, { force: true });
  await toFile(git, mirror, join(mirror, ".."), args, patch);
  const fits = statSync(patch).size <= max;
  let text = fits;
  if (fits) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(patch));
    } catch {
      text = false;
    }
  }
  if (!text) rmSync(patch);
  return { paths, patch: text ? patch : undefined };
}

/** Delete the recovery ref of the store `mirror` only if it still names the landed commit. */
export async function dropRecovery(git: Git, mirror: string, branch: string, head: string) {
  if ((await git.remote(mirror, mirror, branch)) !== head) return;
  await git.deleteRef(mirror, mirror, branch, head);
}

/** Whether `left` and `right` share any history. */
export async function commonHistory(git: Git, mirror: string, left: string, right: string) {
  const done = await git.run(join(mirror, ".."), [mirror], ["merge-base", left, right]);
  if (done.stopped === undefined && done.exit === 0) return true;
  if (done.stopped === undefined && done.exit === 1) return false;
  throw new Error(done.why("git merge-base"));
}

/** The queue's merge of `head` into `base`, a merge commit titled `title`; undefined on a conflict. */
export async function queueMerge(
  git: Git,
  mirror: string,
  base: string,
  head: string,
  scratch: string,
  title: string,
) {
  const tree = await git.mergeTree(mirror, base, head, scratch);
  if (tree === undefined) return undefined;
  return git.ok(mirror, ["commit-tree", tree, "-p", base, "-p", head, "-m", title]);
}

/** The SHA-256 of the binary diff from `base` to `head` (written to `output`, then removed). */
export async function delta(
  git: Git,
  mirror: string,
  base: string,
  head: string,
  output: string,
): Promise<Buffer> {
  const args = [
    "diff",
    "--binary",
    "--no-renames",
    "--full-index",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    base,
    head,
    "--",
  ];
  rmSync(output, { force: true });
  try {
    await toFile(git, mirror, join(mirror, ".."), args, output);
    return createHash("sha256").update(readFileSync(output)).digest();
  } finally {
    rmSync(output, { force: true });
  }
}

/** Move `branch` at `url` from `old` to `head`, only while it is at `old`. */
export async function updateBase(
  git: Git,
  mirror: string,
  url: string,
  branch: string,
  old: string,
  head: string,
) {
  let has: boolean;
  try {
    has = await git.contains(mirror, old, head);
  } catch (e) {
    return { why: (e as Error).message, refused: false } satisfies PushError;
  }
  if (!has)
    return {
      why: "The new head does not contain the expected old base.",
      refused: false,
    } satisfies PushError;
  return git.pushWithLease(
    mirror,
    url,
    `--force-with-lease=refs/heads/${branch}:${old}`,
    `${head}:refs/heads/${branch}`,
  );
}
