/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The rules of a Queue entry: fetched with the command of the Queue policy, or
// else the machine's routing, the same lookup the Runs use.

import type { RunnerConfig } from "./runner-config.ts";
import { missingNote } from "./runner-rules.ts";
import { type RulesSourceOptions, resolveRules, resolveRulesFor } from "./runner-rules-source.ts";

type Obj = Record<string, unknown>;
type Resolved = { entry: Obj; missing: string | undefined };

/**
 * Entry `q` with the knowledge-base entries of its rules fetched on this machine, the
 * same way as for every other role, and the note naming each missing entry
 * and why (undefined when none is missing), for the Queue's log. The Queue
 * runs no agent and its checks are commands that do not read the rules, so
 * the rules reach the checks in no way.
 */
export async function queueRules(
  cfg: Pick<RunnerConfig, "rules_command">,
  q: Obj,
  o: RulesSourceOptions = {},
): Promise<Resolved> {
  const entry = await resolveRules(cfg, q, o);
  return { entry, missing: missingNote(entry) };
}

/** `queueRules` with the command of the policy first, else the routing in `configDir`. */
export async function queueRulesFor(
  cfg: Pick<RunnerConfig, "rules_command">,
  configDir: string,
  q: Obj,
  o: RulesSourceOptions = {},
): Promise<Resolved> {
  const entry = await resolveRulesFor(cfg, configDir, q, o);
  return { entry, missing: missingNote(entry) };
}
