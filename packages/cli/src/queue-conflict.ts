/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The evidence of a landing that conflicts with the base.

import { rmSync } from "node:fs";
import { review } from "@hitmeup/proto";
import { conflict } from "./runner-conflict.ts";
import type { Git } from "./runner-git.ts";

/** The base `head` did not merge with and the conflicted files, as evidence; empty when git cannot say. */
export async function conflictNamed(
  git: Git,
  m: string,
  base: string,
  head: string,
  output: string,
): Promise<review.ConflictEvidence> {
  try {
    const found = await conflict(git, m, base, head, output);
    if (found?.paths === undefined) return [];
    const one = [{ base, paths: [...new Set(found.paths)].slice(0, 100), diff: null }];
    return review.conflictDiffsError(one) === undefined ? one : [];
  } catch {
    return [];
  } finally {
    rmSync(output, { force: true });
  }
}
