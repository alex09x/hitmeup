/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import type { Agent, ReviewRouting } from "@hitmeup/proto";
import { RefusedError } from "./route.ts";
import { floorHold } from "./route-floor.ts";
import { pool } from "./route-pool.ts";
import type { Quota } from "./route-quota.ts";
import { type Cached, launch } from "./worker-catalog.ts";
import { loadPolicy, type Role } from "./worker-policy.ts";

export const refused = (why: string) => new RefusedError({ said: why, kept: why });

export const capacityRefused = (why: string) =>
  new RefusedError({ said: why, kept: why, capacity: true });

/** The stored week of `a`'s provider, or why its own threshold refuses it (route-floor.ts). */
export function under(
  config: string,
  a: Agent,
  now: number,
  role?: Role,
): Quota | undefined | RefusedError {
  // An API agent has no weekly threshold: floorHold gives it no week and no hold.
  const f = floorHold(config, a, now, role);
  return f.hold === undefined
    ? f.quota
    : new RefusedError({ said: f.hold.said, kept: f.hold.kept });
}

export interface Candidate {
  agent: Agent;
  argv: string[];
  /** Below its threshold when the choice began: not offered to Jev, but a fallback. */
  held: boolean;
}

/** Every agent that may take a Run now, none of the family `avoid`; else why none may. */
export function candidates(
  config: string,
  c: Cached,
  now: number,
  avoid?: string,
  role?: Role,
): Candidate[] {
  const trust = loadPolicy(config).trust;
  // The pool the report of the limits reads too (route-pool.ts).
  let p: ReturnType<typeof pool>;
  try {
    p = pool(config, c, trust, avoid, now);
  } catch (e) {
    throw refused((e as Error).message);
  }
  const out: Candidate[] = [];
  let low: RefusedError | undefined;
  const full = p.full;
  for (const a of p.open) {
    const u = under(config, a, now, role);
    if (u instanceof RefusedError) {
      low ??= u;
      try {
        out.push({ agent: a, argv: launch(trust, a), held: true });
      } catch {
        // Not launchable: no fallback either.
      }
    } else out.push({ agent: a, argv: launch(trust, a), held: false });
  }
  if (out.some((x) => !x.held)) return out;
  if (full !== undefined) {
    throw capacityRefused(
      `every agent that may take this work runs as many Runs as the limits allow (the agent ${full}; the limits of parallel Runs in all or per agent)`,
    );
  }
  if (low !== undefined) throw low;
  if (p.shut.length > 0) throw refused(p.shut.map((x) => x.why).join("; "));
  throw refused("no agent of this machine's catalog may take this work");
}

/** Why no work is taken now: no agent of the catalog may take it. */
export function catalogBlocked(
  config: string,
  c: Cached,
  now: number,
  role?: Role,
): string | undefined {
  try {
    candidates(config, c, now, undefined, role);
    return undefined;
  } catch (e) {
    if (e instanceof RefusedError) return `${e.refused.said}; no work is taken`;
    throw e;
  }
}

/** Keep only the models admitted by the review selector. */
export function reviewCandidates(
  config: string,
  c: Cached,
  selected: ReviewRouting["agents"],
): Candidate[] {
  const trust = loadPolicy(config).trust;
  return selected.flatMap(({ agent, models }): Candidate[] => {
    const a = c.catalog.agents.find((entry) => entry.name === agent);
    return a === undefined
      ? []
      : [
          {
            agent: { ...a, models: a.models.filter((m) => models.includes(m.id)) },
            argv: launch(trust, a),
            held: false,
          },
        ];
  });
}
