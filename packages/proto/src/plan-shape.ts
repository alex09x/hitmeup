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
  function depth(index: number, visiting: Set<number>): number {
    if (visiting.has(index)) return 0;
    visiting.add(index);
    let longest = 0;
    for (const dependency of tickets[index]?.blocked_by ?? []) {
      if (Number.isInteger(dependency) && dependency >= 1 && dependency <= tickets.length) {
        longest = Math.max(longest, depth(dependency - 1, visiting));
      }
    }
    visiting.delete(index);
    return longest + 1;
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
