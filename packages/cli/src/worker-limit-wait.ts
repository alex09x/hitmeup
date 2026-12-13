/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker's waits for a weekly limit, one per role. Each pass looks at
// them again (route-wait.ts), so a new week, limit, threshold or team ends a
// wait on the next pass; the pass says so once when a role starts waiting and
// once when it stops, and not on cycles that change nothing. What was said is
// kept in `<config>/worker/limit-wait.json`, so a restarted worker neither
// says an old wait again nor forgets to say it ended.

import { files } from "@hitmeup/client";
import { persist, workerDir } from "./route-quota.ts";
import { reviewRouting } from "./route-review.ts";
import { describe, limitWait, reviewHeld, type Waiting } from "./route-wait.ts";
import type { Cached } from "./worker-catalog.ts";
import type { Trust } from "./worker-policy.ts";

const FILE = "limit-wait.json";

/**
 * The keys `review` (the whole role) and `review:<family>` are one wait for the
 * log when a wait moves between them; two family keys stay separate waits.
 */
function sameWait(a: string, b: string): boolean {
  return (a === "review" && b.startsWith("review:")) || (b === "review" && a.startsWith("review:"));
}

/** What was said and is still on: the agents each role waits for. */
function said(config: string): Record<string, string[]> {
  try {
    const v = files.loadJson(workerDir(config), FILE);
    if (v === null || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Record<string, string[]> = {};
    for (const [role, a] of Object.entries(v as Record<string, unknown>))
      if (Array.isArray(a) && a.every((x) => typeof x === "string")) out[role] = a as string[];
    return out;
  } catch {
    return {};
  }
}

/** A wait as the machine report carries it (the server shows it on the Tickets it holds back). */
function reported(role: string, w: Waiting, family?: string) {
  return {
    role,
    ...(family === undefined ? {} : { family }),
    agents: w.agents.map((a) => ({
      agent: a.agent,
      provider: a.provider,
      ...(a.resets_at === null ? {} : { resets_at: a.resets_at }),
    })),
    ...(w.resets_at === null ? {} : { resets_at: w.resets_at }),
  };
}

/**
 * Add the waits that hold now to a machine report; says nothing and keeps
 * nothing, so every report states what the next pass would decide. Without a
 * catalog no role waits for a limit.
 */
export function addWaits(
  report: Record<string, unknown>,
  config: string,
  catalog: Cached | undefined,
  trust: Trust,
  now: number,
): void {
  if (catalog === undefined) return;
  const out: ReturnType<typeof reported>[] = [];
  for (const role of ["shape", "build", "review"]) {
    const w = limitWait(config, catalog, trust, role, now);
    if (w !== undefined) out.push(reported(role, w));
  }
  if (!out.some((w) => w.role === "review"))
    for (const [family, w] of reviewHeld(config, catalog, trust, now))
      out.push(reported("review", w, family));
  report.review_routing = reviewRouting(config, catalog, trust, now);
  if (out.length > 0) report.waits = out.slice(0, 32);
}

/**
 * The roles that wait for a weekly limit now; says each start and end once.
 * `catalog` undefined (none set, or none on): no role waits for a limit.
 */
export function limitWaits(
  config: string,
  catalog: Cached | undefined,
  trust: Trust,
  roles: Iterable<string>,
  now: number,
  out: (line: string) => void,
  zone?: string,
): Map<string, Waiting> {
  const waits = new Map<string, Waiting>();
  if (catalog !== undefined) {
    for (const role of new Set(roles)) {
      const w = limitWait(config, catalog, trust, role, now);
      if (w !== undefined) waits.set(role, w);
    }
    // A review held for some builder families only still claims: the claim
    // leaves the Tickets of those families (keys `review:<family>`).
    if (!waits.has("review") && new Set(roles).has("review")) {
      for (const [family, w] of reviewHeld(config, catalog, trust, now))
        waits.set(`review:${family}`, w);
    }
  }
  const before = said(config);
  const after: Record<string, string[]> = {};
  for (const [role, w] of waits) {
    after[role] = w.agents.map((a) => JSON.stringify([a.agent, a.family, a.threshold, a.closed]));
    const previous = before[role];
    if (
      previous === undefined
        ? !Object.keys(before).some((k) => sameWait(k, role))
        : JSON.stringify(previous) !== JSON.stringify(after[role]) &&
          JSON.stringify(previous) !== JSON.stringify(w.agents.map((a) => a.agent))
    )
      out(`waiting for a weekly limit (${role}): ${describe(w, zone)}; no Run is made`);
  }
  for (const role of Object.keys(before)) {
    if (!waits.has(role) && ![...waits.keys()].some((k) => sameWait(k, role)))
      out(`weekly limit wait ended (${role}): an agent may take work again, or the wait changed`);
  }
  if (JSON.stringify(after) !== JSON.stringify(before))
    persist(config, FILE, JSON.stringify(after));
  return waits;
}
