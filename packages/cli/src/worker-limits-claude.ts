/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Claude Code executables that may tell the week, in the order they are
// tried (as worker-limits-codex.ts does for Codex): the one an approved
// enabled agent of the catalog runs (its program is `claude`), the one a
// recipe of the machine runs, then `claude` of the PATH.

import { basename } from "node:path";
import { active, type Cached } from "./worker-catalog.ts";
import { allRecipes, approved, type Policy } from "./worker-policy.ts";

/** A Claude Code CLI, by path or bare (`claude` of the PATH). */
const isClaude = (program: string) => basename(program) === "claude";

/** The programs to try, without repeats. */
export function programs(c: Cached | undefined, p: Policy): string[] {
  const agents =
    c !== undefined && active(c)
      ? c.catalog.agents
          .filter((a) => a.enabled && approved(p.trust, a))
          .map((a) => a.command.program)
      : [];
  const recipes = allRecipes(p).map((r) => r.tool);
  const out: string[] = [];
  for (const program of [...agents, ...recipes].filter(isClaude).concat("claude")) {
    if (!out.includes(program)) out.push(program);
  }
  return out;
}
