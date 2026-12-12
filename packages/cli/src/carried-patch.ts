/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The patch of the saved changes a carried folder gets (no Rust counterpart):
// of a build Run's checkout, and of the writable copies of the repository a
// planning or review Run made for its agent (a shape Run's copy, a Ticket
// review's scratch checkout), each against the commit it was made of.

import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { addNote, FOLDER, type Salvaged } from "./salvage.ts";
import { emptyTree, hasCommit, readResume, savedPatch } from "./saved-work.ts";

/**
 * The commit the saved changes are taken against: the salvage note's start
 * commit (written by whoever saved the folder, not by the record that may be
 * wrong); only a note without one leaves it to the record's. When that commit
 * is not in the checkout, the empty tree, so that every file of the checkout
 * is saved work and none is left out: a record whose start differs from the
 * note's is never the base, even when the note's cannot be found.
 */
export async function savedBase(tree: string, entry: Salvaged): Promise<string> {
  let sha = entry.note?.start_commit ?? null;
  if (sha === null) {
    const read = readResume(join(entry.dir, FOLDER));
    if (read.kind === "readable") sha = read.record.start_commit;
  }
  if (sha !== null && (await hasCommit(tree, sha))) return sha;
  return emptyTree(tree);
}

/**
 * The saved changes of the writable copies `copies` (folders of the saved
 * folder `saved` its resume record lists as filled for the agent), each a
 * repository made of the Run's start commit: one patch, each copy's part with
 * paths relative to that copy. A copy that is no repository, or whose patch
 * cannot be made, adds nothing; its files are carried still.
 */
export async function copiesPatch(
  saved: string,
  copies: string[],
  entry: Salvaged,
): Promise<Buffer> {
  const parts: Buffer[] = [];
  for (const copy of copies) {
    const tree = join(saved, copy);
    if (!existsSync(join(tree, ".git"))) continue;
    // Git trusts the checkout it is run in: a link that leads out of the saved folder
    // would make it read (and run the hooks and configuration of) another repository.
    const outside = outsideOf(saved, [tree, join(tree, ".git")]);
    if (outside !== undefined) {
      addNote(entry, `no patch of ${copy}: ${outside} resolves outside the saved folder`);
      continue;
    }
    try {
      parts.push(await savedPatch(tree, await savedBase(tree, entry)));
    } catch {
      // The saved files of the copy are in the carried files folder.
    }
  }
  return Buffer.concat(parts);
}

/** The first of `paths` that does not resolve to a place inside folder `saved` (or cannot be resolved), or undefined. */
function outsideOf(saved: string, paths: string[]): string | undefined {
  let root: string;
  try {
    root = realpathSync(saved);
  } catch {
    return saved;
  }
  for (const p of paths) {
    try {
      const real = realpathSync(p);
      if (real !== root && !real.startsWith(root + sep)) return p;
    } catch {
      return p;
    }
  }
  return undefined;
}

/**
 * The writable copies saved folder `saved` holds when its resume record cannot
 * say: the checkout (`tree`) of every scope folder of a Run that works in a copy
 * of the repository (a shape Run, a Ticket review), relative to `saved`. Each is
 * told from the listing made when it was filled (`tree.files.json` beside it)
 * and from the commit it was made of.
 */
export function foundCopies(saved: string): string[] {
  let names: string[];
  try {
    names = readdirSync(saved).filter((n) => /^(shape|review)(-[0-9]+)?$/.test(n));
  } catch {
    return [];
  }
  return names
    .sort()
    .map((n) => `${n}/tree`)
    .filter((t) => existsSync(join(saved, t, ".git")));
}
