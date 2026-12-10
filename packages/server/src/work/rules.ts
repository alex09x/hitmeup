/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The rules block of every hand-off: the builder and fixer, the reviewer, the
// planner, the Queue and the coordinator all get the current rules of the
// project from here, so the roles do not drift apart. The server hands only
// the entry keys; the runner on the machine fetches the entries. A project with
// no rules (or rules with no text and no keys) gets no block, and an older
// runner ignores the key.

import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { rulesCurrent } from "@hitmeup/store/src/project/rules.ts";

/** The rules as a hand-off carries them. */
export type RulesHandoff = { revision: number; text: string; keys: string[] };

/** `{rules: {revision, text, keys}}` to spread into a hand-off, or `{}` when the project has none. */
export function rulesBlock(db: ProjectDb): { rules?: RulesHandoff } {
  const r = rulesCurrent(db);
  if (r === null || (r.text === "" && r.keys.length === 0)) return {};
  return { rules: { revision: r.revision, text: r.text, keys: [...r.keys] } };
}
