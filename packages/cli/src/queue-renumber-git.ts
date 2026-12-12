/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Queue: the git work of renumbering a colliding migration at landing. The
// plan is queue-renumber.ts (pure); this builds the landing commit: the
// candidate with its new migrations moved to the free numbers, merged with
// the base, and the base's migration list with the new entries added as text.
// No script of the repository runs.

import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  addToIndex,
  IndexRewriteError,
  MIGRATION_LAYOUT,
  type MigrationRename,
  parseMigrationPath,
  planRenumber,
} from "./queue-renumber.ts";
import { conflict } from "./runner-conflict.ts";
import { Git, type Tree } from "./runner-git.ts";

export interface Renumbered {
  /** The landing commit: parents the base and the candidate, the candidate's message. */
  commit: string;
  renames: MigrationRename[];
}

/** The commit already made with the landing tree `tree`, if there is one. */
export type Reuse = (tree: string) => Promise<string | undefined>;

/** The Queue's log line: databases and numbers only, so no name of the repository is in it. */
export const renumberNote = (renames: readonly MigrationRename[]): string =>
  `migration renumbered at landing: ${renames
    .map(
      (r) =>
        `${r.db} v${String(r.number).padStart(3, "0")} -> v${String(r.toNumber).padStart(3, "0")}`,
    )
    .join(", ")}`;

const names = (text: string): string[] => text.split("\0").filter((p) => p !== "");

/** The `mode`, blob of `path` in `rev`, or undefined when it is not there. */
async function entry(git: Git, m: string, rev: string, path: string) {
  const out = await git.ok(m, ["ls-tree", "-z", rev, "--", path]);
  const m1 = /^(\d+) blob ([0-9a-f]+)\t/.exec(out);
  return m1?.[1] === undefined || m1[2] === undefined ? undefined : { mode: m1[1], blob: m1[2] };
}

async function tryRenumber(
  git: Git,
  m: string,
  old: string,
  head: string,
  message: string,
  scratch: string,
  reuse: Reuse,
): Promise<Renumbered | undefined> {
  mkdirSync(scratch, { recursive: true });
  // Git before 2.38 has no `merge-tree --write-tree` and cannot name conflicts: red as before.
  const found = await conflict(git, m, old, head, join(scratch, "conflict.raw")).catch(
    () => undefined,
  );
  const conflicted = found?.paths;
  if (conflicted === undefined) return undefined;
  // Two candidates with one new migration each write the same list lines: git merges the list
  // without a conflict, yet it holds the other candidate's entry at the number taken. The list is
  // rewritten from the base in every renumbering, so a colliding migration alone counts with it.
  const listPath = MIGRATION_LAYOUT.indexPath;
  const colliding = conflicted.some((p) => parseMigrationPath(p) !== null);
  const paths =
    colliding && !conflicted.includes(listPath) ? [...conflicted, listPath] : conflicted;
  const mb = await git.ok(m, ["merge-base", old, head]);
  const dir = MIGRATION_LAYOUT.schemaDir;
  const plan = planRenumber({
    conflicted: paths,
    added: names(
      await git.ok(m, [
        "diff",
        "--name-only",
        "-z",
        "--diff-filter=A",
        "--no-renames",
        mb,
        head,
        "--",
      ]),
    ),
    baseFiles: names(await git.ok(m, ["ls-tree", "-r", "--name-only", "-z", old, "--", dir])),
  });
  if (plan.kind !== "plan") return undefined;

  // The candidate with its migrations moved and its own edit of the list dropped (the list is
  // written from the base below); every source is read before any is removed.
  const work: Tree = { dir: join(scratch, "tree"), index: join(scratch, "index") };
  mkdirSync(work.dir, { recursive: true });
  const sources = await Promise.all(plan.renames.map((r) => entry(git, m, head, r.from)));
  const listed = await entry(git, m, mb, MIGRATION_LAYOUT.indexPath);
  if (listed === undefined || sources.some((s) => s === undefined)) return undefined;
  await git.at(m, work, ["read-tree", head]);
  await git.at(m, work, [
    "update-index",
    "--force-remove",
    "--",
    ...plan.renames.map((r) => r.from),
  ]);
  for (const [i, r] of plan.renames.entries()) {
    const s = sources[i] as { mode: string; blob: string };
    await git.at(m, work, ["update-index", "--add", "--cacheinfo", `${s.mode},${s.blob},${r.to}`]);
  }
  await git.at(m, work, [
    "update-index",
    "--add",
    "--cacheinfo",
    `${listed.mode},${listed.blob},${MIGRATION_LAYOUT.indexPath}`,
  ]);
  const moved = await git.at(m, work, ["write-tree"]);
  const candidate = await git.ok(m, ["commit-tree", moved, "-p", head, "-m", message]);

  const merged = await git.mergeTree(m, old, candidate, join(scratch, "merge"));
  if (merged === undefined) return undefined;
  const text = await git.ok(m, ["cat-file", "blob", `${old}:${MIGRATION_LAYOUT.indexPath}`]);
  // `ok` trims the text: the list ends with one newline in every file gen-schema.ts writes.
  const index = addToIndex(
    `${text}\n`,
    plan.renames.map((r) => ({ db: r.db, number: r.toNumber })),
  );
  const blob = await git.run(scratch, [m], ["hash-object", "-w", "--stdin"], undefined, index);
  const written = Git.said(blob, ["hash-object"]);
  const fin: Tree = { dir: join(scratch, "tree2"), index: join(scratch, "index2") };
  mkdirSync(fin.dir, { recursive: true });
  await git.at(m, fin, ["read-tree", merged]);
  await git.at(m, fin, [
    "update-index",
    "--add",
    "--cacheinfo",
    `${listed.mode},${written},${MIGRATION_LAYOUT.indexPath}`,
  ]);
  const tree = await git.at(m, fin, ["write-tree"]);
  // A landing an earlier pass staged with this very tree is taken as it is: no second merge commit.
  const commit =
    (await reuse(tree)) ??
    (await git.ok(m, ["commit-tree", tree, "-p", old, "-p", head, "-m", message]));
  return { commit, renames: plan.renames };
}

/**
 * The landing commit of `head` on `old` with the candidate's new migrations
 * renumbered, when the merge conflicts only on colliding new migrations and
 * the migration list; undefined for any other conflict (and when git cannot
 * name the conflicted paths), which stays red as before. A commit `reuse`
 * names for the landing tree is the landing commit; no new one is written.
 */
export async function renumberAtLanding(
  git: Git,
  m: string,
  old: string,
  head: string,
  message: string,
  scratch: string,
  reuse: Reuse = async () => undefined,
): Promise<Renumbered | undefined> {
  try {
    return await tryRenumber(git, m, old, head, message, scratch, reuse);
  } catch (e) {
    if (e instanceof IndexRewriteError) return undefined;
    throw e;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
