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

import { existsSync } from "node:fs";
import { join } from "node:path";
import { FOLDER, type Salvaged } from "./salvage.ts";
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
    try {
      parts.push(await savedPatch(tree, await savedBase(tree, entry)));
    } catch {
      // The saved files of the copy are in the carried files folder.
    }
  }
  return Buffer.concat(parts);
}
