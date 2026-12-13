/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a finished check does to an agent's model list: the models it still
// offers lose the `gone` mark, the ones it no longer offers are switched off
// and marked, and the ones it offers that the catalog lacks are added.

import { type Agent, type CheckResult, matchOffered } from "@hitmeup/proto";

/** The ids of models a check would add, and whether it changes anything. */
export function planMerge(agent: Agent, result: CheckResult) {
  const offered = result.models.map((m) => ({ id: m.id, full: m.full }));
  const match = matchOffered(agent.models, offered);
  const added: string[] = [];
  for (const id of match.new) {
    if (!agent.models.some((m) => m.id === id) && !added.includes(id)) added.push(id);
  }
  const gone = new Set(match.gone);
  const changed = agent.models.some(
    (m) => (m.gone ?? false) !== gone.has(m.id) || (gone.has(m.id) && m.enabled),
  );
  return { match, added, changed: changed || added.length > 0 };
}

/** Apply the plan to `agent` in place. */
export function mergeCheck(agent: Agent, result: CheckResult): void {
  const { match, added } = planMerge(agent, result);
  const gone = new Set(match.gone);
  for (const m of agent.models) {
    if (gone.has(m.id)) {
      m.enabled = false;
      m.gone = true;
    } else {
      // A model that came back stays disabled until the owner enables it.
      m.gone = false;
    }
  }
  for (const id of added) {
    agent.models.push({ id, enabled: false, description: "", aliases: [], gone: false });
  }
  // The catalog stays valid: the fallback model must be an enabled one, so a
  // fallback that went is cleared (the runner then uses the agent's default).
  const f = agent.fallback_model;
  if (f !== undefined && !agent.models.some((m) => m.enabled && m.id === f)) {
    delete agent.fallback_model;
  }
}
