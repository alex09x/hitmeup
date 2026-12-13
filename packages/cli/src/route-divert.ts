/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The diversion to API agents: a rule, not a score. A subscription agent that
// is held under its weekly threshold, or whose pace forecasts its week empty
// before the reset, leaves the candidate set whenever an open API agent of
// the same family can take the Run, so Jev's probabilities never decide
// between them. With no such API agent the choice stands as it is. An API
// agent never takes a Run of another family: only the family's own counts.

import type { Agent } from "@hitmeup/proto";
import { usable } from "./route-gone.ts";
import { ahead } from "./route-pace-choice.ts";

interface Cand {
  agent: Agent;
  /** Below its weekly threshold when the choice began. */
  held: boolean;
}

const fam = (x: Cand) => x.agent.family.toLowerCase();

/** The candidates without the family's subscription agents when the rule fires, and the reason. */
export function divert<T extends Cand>(
  config: string,
  cands: T[],
  now: number,
  /** Which API agents can take the Run; by default one with an enabled model. */
  can: (x: T) => boolean = (x) => x.agent.models.some((m) => usable(x.agent.name, m)),
): { cands: T[]; why?: string } {
  const cause = new Map<string, string>();
  for (const x of cands) {
    if (x.agent.api_key !== undefined || cause.has(fam(x))) continue;
    const c = x.held
      ? "held under its weekly threshold"
      : ahead(config, x.agent, now) && "ahead of its pace";
    if (c === false) continue;
    const open = cands.some(
      (y) => y.agent.api_key !== undefined && !y.held && fam(y) === fam(x) && can(y),
    );
    if (open) cause.set(fam(x), `${x.agent.name} ${c}`);
  }
  if (cause.size === 0) return { cands };
  const kept = cands.filter((x) => x.agent.api_key !== undefined || !cause.has(fam(x)));
  return {
    cands: kept,
    why: `${[...cause.values()].join(", ")}: the family's API agents take the work`,
  };
}
