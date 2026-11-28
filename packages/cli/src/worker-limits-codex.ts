/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Codex executables that may tell the week, in the order they are tried
// (crates/hmu/src/worker_limits_codex.rs): the one an approved agent of the
// catalog runs (its program is `codex`), the one a recipe of the machine
// runs, then what `codex-acp` relies on: the `codex` of the executor's own
// PATH, then the routing file's `codex`. A path gone stale never hides the
// next one. An adapter marked unconnected does not stop the read: it is the
// Codex CLI that is read.

import { basename } from "node:path";
import { codexPrograms } from "./route-config.ts";
import { active, type Cached } from "./worker-catalog.ts";
import { allRecipes, approved, type Policy } from "./worker-policy.ts";

/** A Codex CLI, by path or bare (`codex` of the PATH). */
const isCodex = (program: string) => basename(program) === "codex";

/** The programs to try, without repeats. */
export function programs(
  config: string,
  v: (k: string) => string | undefined,
  c: Cached | undefined,
  p: Policy,
): string[] {
  const agents =
    c !== undefined && active(c)
      ? c.catalog.agents
          .filter((a) => a.enabled && approved(p.trust, a))
          .map((a) => a.command.program)
      : [];
  const recipes = allRecipes(p).map((r) => r.tool);
  const out: string[] = [];
  for (const program of [...agents, ...recipes]
    .filter(isCodex)
    .concat("codex", codexPrograms(config, v))) {
    if (!out.includes(program)) out.push(program);
  }
  return out;
}
