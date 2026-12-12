/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

/** Summarize the immediately runnable tickets and longest dependency path. */
export function planShape(tickets: readonly { blocked_by: readonly number[] }[]): {
  startsAtOnce: number;
  total: number;
  longestChain: number;
} {
  const depths = new Map<number, number>();
  let cycles = 0;
  function depth(index: number, visiting: Set<number>): number {
    if (visiting.has(index)) {
      cycles++;
      return 0;
    }
    const cached = depths.get(index);
    if (cached !== undefined) return cached;
    const cyclesBefore = cycles;
    visiting.add(index);
    let longest = 0;
    for (const dependency of tickets[index]?.blocked_by ?? []) {
      if (Number.isInteger(dependency) && dependency >= 1 && dependency <= tickets.length) {
        longest = Math.max(longest, depth(dependency - 1, visiting));
      }
    }
    visiting.delete(index);
    const result = longest + 1;
    if (cycles === cyclesBefore) depths.set(index, result);
    return result;
  }

  return {
    startsAtOnce: tickets.filter((ticket) => ticket.blocked_by.length === 0).length,
    total: tickets.length,
    longestChain: tickets.reduce(
      (longest, _, index) => Math.max(longest, depth(index, new Set())),
      0,
    ),
  };
}

/** The numbers of a draft plan of unknown shape; null when it is not a non-empty list of Tickets. */
export function planShapeOf(
  plan: unknown,
): { startsAtOnce: number; total: number; longestChain: number } | null {
  if (!Array.isArray(plan) || plan.length === 0) return null;
  return planShape(
    plan.map((t: unknown) => {
      const b = (t as { blocked_by?: unknown } | null)?.blocked_by;
      return { blocked_by: Array.isArray(b) ? (b as number[]) : [] };
    }),
  );
}

/** `starts at once: 5 of 8; longest chain: 3`, or null when `plan` has no Tickets. */
export function planShapeLine(plan: unknown): string | null {
  const s = planShapeOf(plan);
  return s === null
    ? null
    : `starts at once: ${s.startsAtOnce} of ${s.total}; longest chain: ${s.longestChain}`;
}

/** An advisory hint to merge, when the longest chain is long relative to the plan; null otherwise. Never blocks a plan. */
export function planChainHint(plan: unknown): string | null {
  const s = planShapeOf(plan);
  if (s === null || s.longestChain < 3 || s.longestChain * 2 <= s.total) return null;
  return `hint: the longest chain is ${s.longestChain} of ${s.total} Tickets; parts that run one after another with nothing beside them may be one Ticket (advisory only)`;
}
