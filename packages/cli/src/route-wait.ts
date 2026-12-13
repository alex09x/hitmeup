/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Waiting for a weekly limit, decided before any Run exists: a role waits when
// every agent the choice may look at (route-pool.ts) is under its own
// threshold or busy (above it, no free place), and at least one is under. Then no Ticket is claimed, so no Run is made
// only to be refused. Anything else (no agent of another family, a missing
// catalog) is not this wait and stays what it was. The rule is the choice's own (route-catalog.ts), read
// again on every pass, so a new week, limit, threshold or team ends it.

import type { Agent } from "@hitmeup/proto";
import { limitKey } from "./limit-key.ts";
import { FLOOR } from "./route-config.ts";
import { floorOf } from "./route-floor.ts";
import { held, localText } from "./route-limits.ts";
import { pool } from "./route-pool.ts";
import { stored } from "./route-quota.ts";
import { type Cached, eligible } from "./worker-catalog.ts";
import type { Trust } from "./worker-policy.ts";

/** An agent kept back by its provider's week. */
export interface Held {
  agent: string;
  family?: string;
  /** The provider whose week it is (the limit key). */
  provider: string;
  left: number;
  threshold: number;
  /** Unix seconds; null: the week reports no reset. */
  resets_at: number | null;
  /** Set when the budget ledger closes the agent (an API agent): why. */
  closed?: string;
}

/** What a role waits for. */
export interface Waiting {
  agents: Held[];
  /** The earliest known reset, unix seconds; null: none is known. */
  resets_at: number | null;
}

const pct = (x: number) => `${(x * 100).toFixed(0)} %`;

/** The wait in one line: who it waits for, and until when (or that the time is unknown). */
export function describe(w: Waiting, zone?: string): string {
  const who = w.agents
    .map((a) =>
      a.closed !== undefined
        ? `${a.agent} (${a.closed})`
        : `${a.agent} (${a.family ?? a.provider}: ${pct(a.left)} left, under ${pct(a.threshold)})`,
    )
    .join(", ");
  const when =
    w.resets_at === null ? "reset time unknown" : `resets ${localText(w.resets_at, zone)}`;
  return `${who}; ${when}`;
}

function familiesOf(c: Cached, trust: Trust): string[] {
  try {
    return [...new Set(eligible(c, trust).map((a) => a.family.toLowerCase()))].sort();
  } catch {
    return [];
  }
}

/** The agents of one pool that are under their week; undefined when the pool is not limit-only. */
function heldIn(
  config: string,
  c: Cached,
  trust: Trust,
  avoid: string | undefined,
  now: number,
  role: string,
) {
  let p: ReturnType<typeof pool>;
  try {
    p = pool(config, c, trust, avoid, now);
  } catch {
    return undefined;
  }
  // An agent above its threshold with a free place lifts the wait. One above it
  // without a free place is busy: it holds the wait while it is busy, and is
  // not listed. At least one agent must be under its week.
  const out: Held[] = p.shut.map(({ agent, why }) => ({
    agent: agent.name,
    provider: limitKey(agent).key,
    left: 0,
    threshold: FLOOR,
    resets_at: null,
    closed: why,
  }));
  const open = new Set(p.open.map((a) => a.name));
  for (const a of p.kept) {
    const h = under(config, a, now, role);
    if (h !== undefined) out.push(h);
    else if (open.has(a.name)) return undefined;
  }
  return out.length === 0 ? undefined : out;
}

function under(config: string, a: Agent, now: number, role: string): Held | undefined {
  if (a.api_key !== undefined) return undefined;
  const provider = limitKey(a).key;
  const q = stored(config, provider, now);
  const threshold = floorOf(a, role);
  if (q === undefined || !held(q.weekly_left, threshold)) return undefined;
  return {
    agent: a.name,
    ...(role === "review" ? { family: a.family } : {}),
    provider,
    left: q.weekly_left,
    threshold,
    resets_at: q.resets_at,
  };
}

/**
 * What `role` waits for at `now` (unix ms), or undefined when some agent may
 * take its work or it is kept back for a reason other than a week. A review
 * waits as a role only when every agent is under its week: whatever family
 * built the Ticket it would claim, none could review it. A review that is held
 * for some families only is decided per Ticket (`reviewHeld`).
 */
export function limitWait(
  config: string,
  c: Cached,
  trust: Trust,
  role: string,
  now: number,
): Waiting | undefined {
  if (role !== "shape" && role !== "build" && role !== "review") return undefined;
  const h = heldIn(config, c, trust, undefined, now, role);
  return h === undefined ? undefined : waiting(h);
}

function waiting(h: Held[]): Waiting {
  const agents = [...h].sort((a, b) => a.agent.localeCompare(b.agent));
  const known = agents.flatMap((a) => (a.resets_at === null ? [] : [a.resets_at]));
  return { agents, resets_at: known.length === 0 ? null : Math.min(...known) };
}

/**
 * The builder families whose Tickets no reviewer can take for a week only: for
 * each, the reviewers of another family (route-pool.ts) are all under their
 * threshold. Keyed by the lower-cased family, as the claim names it.
 */
export function reviewHeld(
  config: string,
  c: Cached,
  trust: Trust,
  now: number,
): Map<string, Waiting> {
  const out = new Map<string, Waiting>();
  for (const family of familiesOf(c, trust)) {
    const h = heldIn(config, c, trust, family, now, "review");
    if (h !== undefined) out.set(family, waiting(h));
  }
  return out;
}

/** The claim's `held` entry for the review role as a whole: whatever family built the Ticket. */
export const ROLE_WIDE = "*";

/**
 * The `held` map of a review claim: the description of each builder family's
 * wait, and `*` when the review role as a whole waits, which covers a family
 * that is no longer in the team.
 */
export function claimHeld(
  config: string,
  c: Cached,
  trust: Trust,
  now: number,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [family, w] of reviewHeld(config, c, trust, now)) out[family] = describe(w);
  const role = limitWait(config, c, trust, "review", now);
  if (role !== undefined) out[ROLE_WIDE] = describe(role);
  return out;
}
