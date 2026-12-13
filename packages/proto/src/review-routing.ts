/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { z } from "zod";

export const REVIEW_ROUTING_BYTES = 600 * 1024;

export const ReviewRouting = z.strictObject({
  fallback_seconds: z.number().int().min(0).max(86400),
  agents: z
    .array(
      z.strictObject({
        agent: z.string().max(80),
        family: z.string().max(80),
        models: z.array(z.string().max(128)).max(128),
        free: z.boolean(),
        quota: z
          .strictObject({
            threshold: z.number().min(0).max(1),
            left: z.number().min(0).max(1),
            resets_at: z.number().int().nullable(),
          })
          .optional(),
        closed: z.string().max(300).optional(),
      }),
    )
    .max(32),
});
export type ReviewRouting = z.infer<typeof ReviewRouting>;
type Candidate = ReviewRouting["agents"][number];

export interface ReviewOrigin {
  family: string | null;
  model: string | null;
  ready_at: number;
  require_family?: boolean;
}

const pct = (value: number) => `${Math.round(value * 10000) / 100} %`;

/** Choose the review pool using the same rule at claim, on the board, and at launch. */
export function reviewSelection(routing: ReviewRouting, from: ReviewOrigin, now: number) {
  const family = from.family?.trim().toLowerCase() || null;
  if (family === null && from.require_family)
    return { agents: [], sameFamily: false, why: "the candidate's model family is unknown" };
  const model = from.model?.trim().toLowerCase() || null;
  const different = (a: Candidate) => a.family.toLowerCase() !== family;
  const quota = (a: Candidate) =>
    a.quota !== undefined && (a.quota.resets_at === null || a.quota.resets_at * 1000 > now)
      ? a.quota
      : undefined;
  const available = (a: Candidate) =>
    a.models.length > 0 && a.free && a.closed === undefined && quota(a) === undefined;
  const other = routing.agents.filter(different);
  const preferred = other.filter(available);
  if (preferred.length > 0) return { agents: preferred, sameFamily: false };
  const alternatives =
    model === null
      ? []
      : routing.agents
          .filter((a) => !different(a))
          .map((a) => ({ ...a, models: a.models.filter((m) => m.toLowerCase() !== model) }))
          .filter((a) => a.models.length > 0);
  const eligible = alternatives.filter(available);
  if (eligible.length > 0 && now - from.ready_at >= routing.fallback_seconds * 1000)
    return { agents: eligible, sameFamily: true };

  const reasons = [
    ...new Set(
      [...other, ...alternatives].flatMap((a) => {
        const q = quota(a);
        if (q !== undefined)
          return [`${a.agent} (${a.family}): under the ${pct(q.threshold)} review threshold`];
        return a.closed === undefined ? [] : [a.closed];
      }),
    ),
  ].sort();
  let next = "enable an eligible reviewer";
  if (eligible.length > 0)
    next = `a different ${family} model can review after the ${routing.fallback_seconds}s fallback delay`;
  else if ([...other, ...alternatives].some((a) => !a.free && quota(a) === undefined && !a.closed))
    next = "a free reviewer slot";
  else if (family !== null)
    next = `enable an eligible agent of a family other than ${family}, or an eligible different ${family} model`;
  return {
    agents: [],
    sameFamily: false,
    why: [...reasons, next].join("; "),
  };
}
