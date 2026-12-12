/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The pace correction of the choice: each (agent, model) is scored as Jev's
// probability plus its provider's correction (route-pace.ts, scaled by the
// pace weight), plus a small preference for the models the routing file names
// for a review. Jev's probabilities themselves are never changed.

import type { Agent } from "@hitmeup/proto";
import { limitKey } from "./limit-key.ts";
import { loadPace, loadRouting } from "./route-config.ts";
import { correction, paceOf } from "./route-pace.ts";
import { history } from "./route-quota.ts";

/** The bonus of a model the routing file prefers for a review: small beside the weight. */
export const PREFERRED_BONUS = 0.02;

/** One option in the order of the choice: the candidate at `at`, its model and Jev's probability. */
export interface Entry {
  at: number;
  model: string;
  p: number;
}

/** The correction of each candidate (by index), 0 for a provider without a pace. */
export function corrections(config: string, agents: Agent[], now: number): number[] {
  const pace = loadPace(config);
  const byKey = new Map<string, number>();
  return agents.map((a) => {
    const key = limitKey(a).key;
    let v = byKey.get(key);
    if (v === undefined) {
      const c = correction(paceOf(history(config, key), now, pace.window_hours), pace.weight);
      // The largest possible correction is the weight: never more, whatever the samples say.
      v = Math.max(-pace.weight, Math.min(pace.weight, c));
      byKey.set(key, v);
    }
    return v;
  });
}

/** The models the routing file prefers for `role` (only a review is read). */
export function preferred(config: string, role: string): string[] {
  if (role !== "review") return [];
  try {
    return loadRouting(config)?.roles.review?.models ?? [];
  } catch {
    return [];
  }
}

/** `entries` ordered by probability + correction + preference; ties keep their order. */
export function reorder(entries: Entry[], corr: number[], prefer: string[]): Entry[] {
  const score = (e: Entry) =>
    e.p + (corr[e.at] ?? 0) + (prefer.includes(e.model) ? PREFERRED_BONUS : 0);
  return entries
    .map((e, i) => ({ e, i, s: score(e) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.e);
}

/** A short note when the correction changed the order; undefined when it did not. */
export function note(
  before: Entry[],
  after: Entry[],
  names: string[],
  reason: string,
): string | undefined {
  const same = (x: Entry, y: Entry | undefined) =>
    y !== undefined && x.at === y.at && x.model === y.model;
  const a = before[0];
  const b = after[0];
  // Only a change of the first choice is worth a word; the rest is noise among zero chances.
  if (a === undefined || b === undefined || same(a, b)) return undefined;
  const name = (e: Entry) => `${names[e.at]}/${e.model}`;
  return `${reason} put ${name(b)} ahead of ${name(a)}`;
}
