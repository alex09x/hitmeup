/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The usage of a Run from its ACP sessions (crates/hmu/src/run_usage.rs and
// the usage part of run_activity(_acp).rs). A session's `usage_update` says
// the tokens of its context and its cost so far; a Run may have several
// sessions in turn. What is sent is the tokens of the session now speaking
// (the last), and, only when its event has a cost, that cost added to what
// the finished sessions reported in the same currency.

import { usage } from "@hitmeup/proto";

/**
 * What the Run's finished ACP sessions cost, a total per currency. A session
 * counts with the last cost it reported, even if its final update had none.
 */
export class Spent {
  readonly #totals: usage.Cost[] = [];

  /** A finished session's last reported cost joins the total of its currency. */
  add(cost: usage.Cost): void {
    const i = this.#totals.findIndex((t) => t.currency === cost.currency);
    const total = this.#totals[i];
    if (total === undefined) {
      this.#totals.push({ ...cost });
      return;
    }
    this.#totals[i] = usage.plus(total, cost) ?? total;
  }

  total(currency: string): usage.Cost | undefined {
    return this.#totals.find((t) => t.currency === currency);
  }
}

/**
 * `now`, a session's usage as sent: its cost, if the event has one, with the
 * `earlier` sessions' total in that currency added. An event without a cost
 * shows only tokens. A sum the server would refuse is not sent.
 */
export function report(earlier: Spent, now: usage.Usage): usage.Usage {
  const out: usage.Usage = { used: now.used, size: now.size };
  if (now.cost === undefined) return out;
  const before = earlier.total(now.cost.currency);
  const cost = (before === undefined ? undefined : usage.plus(before, now.cost)) ?? now.cost;
  if (usage.costError(cost) === undefined) out.cost = { ...cost };
  return out;
}

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const same = (a: usage.Usage | undefined, b: usage.Usage) =>
  a !== undefined && JSON.stringify(a) === JSON.stringify(b);

/** One ACP session's `usage_update`s: the last value, whether it is new, and its last cost. */
export class SessionUsage {
  #usage: usage.Usage | undefined;
  #fresh = false;
  #cost: usage.Cost | undefined;

  /**
   * The tokens of the context, and the cost if the agent gave one. An event
   * without numbers, or out of bounds, says nothing; a cost that is out of
   * bounds is left out and the tokens are kept. Each event is the session's
   * whole value, so one without cost shows only tokens.
   */
  update(u: Record<string, unknown>): void {
    const { used, size } = u;
    if (!isCount(used) || !isCount(size)) return;
    const said: usage.Usage = { used, size };
    const c = u.cost;
    if (c !== null && typeof c === "object") {
      const { amount, currency } = c as Record<string, unknown>;
      if (typeof amount === "number" && typeof currency === "string") {
        const cost = { amount, currency };
        if (usage.costError(cost) === undefined) said.cost = cost;
      }
    }
    if (usage.usageError(said) !== undefined) return;
    if (said.cost !== undefined) this.#cost = said.cost;
    if (!same(this.#usage, said)) {
      this.#usage = said;
      this.#fresh = true;
    }
  }

  /** The session's usage as it last said it, if it ever did. */
  get last(): usage.Usage | undefined {
    return this.#usage;
  }

  /** The last cost the session reported, if any update had one. */
  get cost(): usage.Cost | undefined {
    return this.#cost;
  }

  /** The session's usage, if it said it anew since the last call. */
  take(): usage.Usage | undefined {
    if (!this.#fresh) return undefined;
    this.#fresh = false;
    return this.#usage;
  }
}
