/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The start of the change a reviewer judges: the merge-base of the hand-off's
// base and the candidate head, so files that came with a newer base are not
// part of the candidate's own change.

import { join } from "node:path";
import type { Git } from "./runner-git.ts";

/**
 * The merge-base of `base` and `head`; `base` itself when the two have no
 * common history or when `head` is not a full commit ID. Any other git failure
 * is an error.
 */
export async function reviewBase(
  git: Git,
  mirror: string,
  base: string,
  head: string,
): Promise<string> {
  const done = await git.run(join(mirror, ".."), [mirror], ["merge-base", base, head]);
  if (done.stopped === undefined && done.exit === 1) return base;
  if (done.stopped !== undefined || done.exit !== 0) throw new Error(done.why("git merge-base"));
  const found = done.out.trim();
  return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(found) ? found : base;
}
