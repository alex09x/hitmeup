/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The limits report of this machine's agents (proto AgentLimitsReport), one
// entry per agent of the catalog, from what the worker already keeps: the
// stored week (limits.json), its pace over the sample history (route-pace.ts),
// the Run journal (route-runs.ts) and the choice's own floor refusal
// (route-floor.ts). The stores hold shares 0..1; the report carries percent
// 0..100 rounded to one decimal, so clock drift alone makes no new report.

import {
  type AgentLimits,
  type AgentLimitsReport,
  type Agent as CatalogAgent,
  type Held,
  LIMITS_FORECAST_MIN,
  LIMITS_HOURS_MAX,
  LIMITS_NAME_MAX,
  LIMITS_PROJECTS_MAX,
  LIMITS_TEXT_MAX,
  type Runs24h,
  type Subscription,
} from "@hitmeup/proto";
import { state as budgetState, closed } from "./agent-budget.ts";
import { CREDIT_REASON, KEY_REASON } from "./agent-credit.ts";
import { limitKey } from "./limit-key.ts";
import { loadPace } from "./route-config.ts";
import { floorHold, floorOf } from "./route-floor.ts";
import { paceOf } from "./route-pace.ts";
import { history, readAt } from "./route-quota.ts";
import { type AgentRuns, agentRuns } from "./route-runs.ts";
import { type Cached, eligible } from "./worker-catalog.ts";
import { loadPolicy } from "./worker-policy.ts";

/** Percent points forecast left at the reset from which the week is said to burn out. */
export const BURNS_OUT_POINTS = 50;

const round1 = (x: number) => Math.round(x * 10) / 10;
const clamp = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);
/** A share 0..1 as percent 0..100, one decimal. */
const percent = (share: number) => clamp(round1(share * 100), 0, 100);

/** The subscription block of `a`, when its provider's week is stored with a reset. */
export function subscription(
  config: string,
  a: CatalogAgent,
  now: number,
): Subscription | undefined {
  const { quota } = floorHold(config, a, now);
  if (quota === undefined || quota.resets_at === null) return undefined;
  const weeklyLeft = percent(quota.weekly_left);
  const out: Subscription = {
    weekly_left: weeklyLeft,
    resets_at: quota.resets_at,
    pace_per_hour: 0,
    forecast_left: weeklyLeft,
    floor: percent(floorOf(a)),
  };
  const { window_hours: windowHours, min_span_hours: minSpan } = loadPace(config);
  // The forecast is taken at the time of the last reading, not of the pass:
  // between two readings it stays the same, so time alone makes no new report.
  const { key } = limitKey(a);
  const seenAt = Math.min(now, readAt(config, key) ?? now);
  const pace = paceOf(history(config, key), seenAt, windowHours, minSpan);
  // No pace (too few samples, or the week unchanged): no spend and no category.
  if (pace === undefined) return out;
  out.pace_per_hour = percent(pace.rate);
  out.forecast_left = clamp(round1(pace.forecast * 100), LIMITS_FORECAST_MIN, 100);
  if (pace.forecast < 0 && pace.hours_to_empty !== undefined) {
    out.forecast_kind = "runs_out_early";
    const early = pace.hours_to_reset - Math.max(0, pace.hours_to_empty);
    out.forecast_hours = clamp(round1(early), 0, LIMITS_HOURS_MAX);
  } else if (out.forecast_left >= BURNS_OUT_POINTS) {
    out.forecast_kind = "burns_out";
  }
  return out;
}

const projectOk = (p: string) => p.length >= 1 && p.length <= LIMITS_NAME_MAX;

/** A record without a prototype: a name such as `__proto__` or `constructor` is a key like any other. */
export const bare = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

/** The Runs block of one agent: none in 24 hours is all zeros. */
function runsOf(r: AgentRuns | undefined): Runs24h {
  if (r === undefined)
    return { total: 0, by_role: { build: 0, fix: 0, review: 0 }, by_project: bare() };
  const names = Object.keys(r.by_project).filter(projectOk).sort().slice(0, LIMITS_PROJECTS_MAX);
  const byProject = bare<number>();
  for (const p of names) byProject[p] = r.by_project[p] as number;
  return { total: r.total, by_role: { ...r.by_role }, by_project: byProject };
}

/** The choice's own refusal line as the report carries it: one line of at most 200 characters. */
function heldOf(config: string, a: CatalogAgent, now: number): Held | undefined {
  const h = floorHold(config, a, now).hold;
  if (h === undefined) return undefined;
  const text = [...h.said.replace(/\s+/g, " ").trim()].slice(0, LIMITS_TEXT_MAX).join("");
  return { reason: h.reason, text };
}

/** The report of every agent of catalog `c` at `now` (unix ms). */
export function buildLimitsReport(config: string, c: Cached, now: number): AgentLimitsReport {
  const runs = agentRuns(config, now);
  // The choice looks only at eligible agents (on, allowed here, connected): only those can be held.
  let open: Set<string>;
  try {
    open = new Set(eligible(c, loadPolicy(config).trust).map((a) => a.name));
  } catch {
    open = new Set();
  }
  const agents = bare<AgentLimits>();
  for (const a of c.catalog.agents) {
    const entry: AgentLimits = { runs_24h: runsOf(runs.get(a.name)) };
    const sub = subscription(config, a, now);
    if (sub !== undefined) entry.subscription = sub;
    if (a.api_key !== undefined) {
      const b = budgetState(config, a.name, a.api_key, now);
      let reason: "bad_key" | "credit_ended" | undefined;
      if (b.off?.reason === KEY_REASON) reason = "bad_key";
      else if (b.off?.reason === CREDIT_REASON || b.left <= 0) reason = "credit_ended";
      entry.key_budget = {
        budget_usd: b.budget,
        spent_usd: b.spent,
        left_usd: Math.max(0, b.left),
        rate_usd_per_hour: b.rate,
        ...(b.expires_at === null ? {} : { bonus_until: b.expires_at }),
        ...(reason === undefined ? { state: "working" } : { state: "off", off_reason: reason }),
      };
    }
    const budgetHold = a.api_key === undefined ? undefined : closed(config, a, now);
    let held: Held | undefined;
    if (open.has(a.name)) {
      held =
        budgetHold === undefined
          ? heldOf(config, a, now)
          : {
              reason: entry.key_budget?.off_reason === "bad_key" ? "bad_key" : "budget",
              text: [...budgetHold.replace(/\s+/g, " ").trim()].slice(0, LIMITS_TEXT_MAX).join(""),
            };
    }
    if (held !== undefined) entry.held = held;
    agents[a.name] = entry;
  }
  return { at: Math.floor(now / 1000), agents };
}
