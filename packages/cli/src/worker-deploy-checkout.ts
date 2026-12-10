/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A fresh checkout of one commit for a deploy step (the migrations check): made
// from the worker's shared clone with the Runner's git helpers, a folder of its
// own that reads the clone's objects, and removed afterwards whatever the step
// did, also when it threw.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Git } from "./runner-git.ts";

/**
 * Run `f` in a fresh checkout of `sha` taken from `mirror` (the shared clone);
 * the checkout is under `root` (the system's temporary folder without it) and is
 * removed when `f` ends or throws. Throws first when `sha` is not in the clone.
 */
export async function withCheckout<T>(
  git: Git,
  mirror: string,
  sha: string,
  f: (dir: string) => Promise<T>,
  root: string = tmpdir(),
): Promise<T> {
  const holder = mkdtempSync(join(root, "hmu-deploy-"));
  try {
    const commit = await git.commit(mirror, sha);
    const dir = join(holder, "tree");
    await git.export(mirror, { dir, index: join(holder, "index") }, commit);
    return await f(dir);
  } finally {
    rmSync(holder, { recursive: true, force: true });
  }
}
