/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What an ACP agent says a Run's session uses (`usage_update`,
// crates/hitmeup-proto/src/usage.rs): the tokens of the session's context
// (taken, and the window's size) and, when the agent knows it, the session's
// cost. It is sent with the Run's activity; the server keeps the last value
// of a Run. Where a Run has several sessions, the device sends the costs
// added up and the tokens of the last. Exported as the `usage` namespace.

import { z } from "zod";

/** The most tokens a context or its window may be. */
export const MAX_TOKENS = 1_000_000_000_000;
/** The most a Run's cost may be, in its currency's units. */
export const MAX_COST = 1_000_000;

/** A cost: an amount in a currency (ISO 4217 code, such as `USD`). */
export const CostShape = z.strictObject({ amount: z.number(), currency: z.string() });
/** The context a session has taken, and its cost if known. */
export const UsageShape = z.strictObject({
  /** Tokens in the context now. */
  used: z.number().int().min(0),
  /** The size of the context window, in tokens. */
  size: z.number().int().min(0),
  cost: CostShape.optional(),
});

export type Cost = z.infer<typeof CostShape>;
export type Usage = z.infer<typeof UsageShape>;

/** The rule `c` breaks, in the Rust words; undefined if none. */
export function costError(c: Cost): string | undefined {
  if (!Number.isFinite(c.amount) || c.amount < 0 || c.amount > MAX_COST) {
    return "A cost is an amount from 0 to 1000000.";
  }
  if (!/^[A-Z]{3}$/.test(c.currency)) {
    return "A cost's currency is a code of three capital letters.";
  }
  return undefined;
}

/** The rule `u` breaks, in the Rust words; undefined if none. */
export function usageError(u: Usage): string | undefined {
  if (u.used > MAX_TOKENS || u.size > MAX_TOKENS) return "Tokens are at most 1000000000000.";
  return u.cost === undefined ? undefined : costError(u.cost);
}

/**
 * `a` and `b` added, when they are of one currency. The sum is not rounded:
 * small costs keep their size, and showing them is where digits are cut.
 */
export function plus(a: Cost, b: Cost): Cost | undefined {
  if (a.currency !== b.currency) return undefined;
  return { amount: a.amount + b.amount, currency: a.currency };
}

export const Usage = UsageShape.superRefine((u, ctx) => {
  const m = usageError(u);
  if (m) ctx.addIssue({ code: "custom", message: m });
});
