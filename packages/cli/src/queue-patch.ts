/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The candidate's own patch by git's stable patch-id: the id of the diff from
// a base to a head does not change when the same change is rebuilt on a newer
// base over shifted context (index lines and line numbers are not part of it).

import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Git } from "./runner-git.ts";
import { toFile } from "./runner-git-merge.ts";

/** The stable patch-id of the diff from `base` to `head`; throws when git fails or the diff is empty. */
export async function patchId(
  git: Git,
  mirror: string,
  base: string,
  head: string,
  scratch: string,
): Promise<string> {
  mkdirSync(scratch, { recursive: true });
  const out = join(scratch, "patch.diff");
  rmSync(out, { force: true });
  const args = [
    "diff",
    "--binary",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    base,
    head,
    "--",
  ];
  try {
    await toFile(git, mirror, join(mirror, ".."), args, out);
    const text = readFileSync(out).toString("latin1");
    if (text === "") throw new Error("The patch is empty.");
    const list = ["patch-id", "--stable"];
    const said = Git.said(await git.run(scratch, undefined, list, undefined, text), list);
    const id = said.split(/\s+/)[0] ?? "";
    if (!/^[0-9a-f]{40,64}$/.test(id)) throw new Error("git patch-id gave no id.");
    return id;
  } finally {
    rmSync(out, { force: true });
  }
}

/**
 * Whether the candidate rebuilt as `old..next` has the very patch the reviewer saw as `base..head`.
 * Any git failure gives false: the Queue then judges by the whole diff as before.
 */
export async function samePatch(
  git: Git,
  mirror: string,
  reviewed: [string, string],
  rebuilt: [string, string],
  scratch: string,
): Promise<boolean> {
  try {
    const a = await patchId(git, mirror, reviewed[0], reviewed[1], join(scratch, "a"));
    const b = await patchId(git, mirror, rebuilt[0], rebuilt[1], join(scratch, "b"));
    return a === b;
  } catch {
    return false;
  }
}
