/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The weekly limits of the providers of a machine's agents, for its report
// (crates/hmu/src/route_limits.rs, reset_time.rs and route_after.rs). The
// figures are the stored ones, the same the choice of an agent reads; a
// provider is held when its week is known and less is left than the lowest
// threshold of its agents that may take work. The report itself starts nothing;
// the worker's reads are in worker-limits-poll.ts.

import type { Budget, Limit, LimitRecipe } from "@hitmeup/proto";
import { state as budgetState } from "./agent-budget.ts";
import { limitKey } from "./limit-key.ts";
import { codexPrograms, FLOOR, loadPace } from "./route-config.ts";
import { overall, verdict } from "./route-limits-roles.ts";
import { paceOf } from "./route-pace.ts";
import {
  CODEX_READ_MS,
  codex,
  history,
  readAt,
  type Seen,
  save,
  stored,
  tool as toolOf,
} from "./route-quota.ts";
import { CLAUDE_READ_MS, claudeProbe } from "./route-quota-claude.ts";
import { share } from "./route-runs.ts";
import { active, type Cached } from "./worker-catalog.ts";
import { type Adapter, readAcp } from "./worker-limits-acp.ts";
import { allRecipes, type Policy, type Trust } from "./worker-policy.ts";

const LIMIT_TOOLS = ["claude", "codex"] as const;

/** A provider is held when its week is known and under the threshold. */
export const held = (left: number | undefined, threshold: number) =>
  left !== undefined && left < threshold;

/** The providers the machine's configuration goes to: the catalog's agents that are on, and the recipes' tools. */
export function providers(c: Cached | undefined, p: Policy): string[] {
  const all = [
    ...allRecipes(p).map((r) => toolOf([r.tool])),
    ...(c !== undefined && active(c)
      ? c.catalog.agents.filter((a) => a.enabled).map((a) => limitKey(a).parser)
      : []),
  ];
  return LIMIT_TOOLS.filter((t) => all.includes(t));
}

/**
 * One limit per provider in `tools`; `recipes` are the machine's, any of
 * which may be routed there. Times are unix seconds. The threshold and the
 * flag are the choice's own, by role (route-limits-roles.ts).
 */
export function limits(
  config: string,
  c: Cached | undefined,
  trust: Trust,
  tools: string[],
  recipes: LimitRecipe[],
  now: number,
): Limit[] {
  const { window_hours: windowHours, min_span_hours: minSpan } = loadPace(config);
  const shares = share(config, now);
  return tools.map((tool) => {
    const week = stored(config, tool, now);
    const left = week?.weekly_left;
    // Without a catalog the choice refuses nothing on a week.
    const all =
      c === undefined ? { threshold: FLOOR, paused: false } : overall(config, c, trust, tool, left);
    const byRole = recipes.map((r): LimitRecipe => {
      const v = c === undefined ? undefined : verdict(config, c, trust, r.role, tool, left);
      if (v === undefined) return { role: r.role, recipe: r.recipe };
      return {
        role: r.role,
        recipe: r.recipe,
        threshold: v.threshold,
        ...(v.paused ? { paused: true } : {}),
      };
    });
    const l: Limit = {
      tool: tool as Limit["tool"],
      threshold: all.threshold,
      paused: all.paused,
      recipes: byRole,
    };
    if (left !== undefined) l.left = left;
    if (week?.resets_at !== undefined && week.resets_at !== null) l.resets_at = week.resets_at;
    const read = readAt(config, tool);
    if (read !== undefined) l.read_at = Math.floor(read / 1000);
    // Signed and unclamped: below -1 when the rate would use more than a week.
    const pace = paceOf(history(config, tool), now, windowHours, minSpan);
    if (pace !== undefined) {
      l.spend_rate = pace.rate;
      l.forecast = pace.forecast;
    }
    const allShare = shares.all[tool];
    if (allShare !== undefined) l.run_share = allShare;
    const bfShare = shares.build_fix[tool];
    if (bfShare !== undefined) l.build_fix_share = bfShare;
    return l;
  });
}

/** Add the limits to a machine report when some recipe or agent goes to a provider that has one. */
export function addLimits(
  report: Record<string, unknown>,
  config: string,
  c: Cached | undefined,
  p: Policy,
  now: number,
): void {
  const live = c !== undefined && active(c) ? c : undefined;
  const recipes = (Array.isArray(report.recipes) ? report.recipes : [])
    .flatMap((r: { role?: unknown; recipe?: unknown }) =>
      typeof r.role === "string" && typeof r.recipe === "string"
        ? [{ role: r.role, recipe: r.recipe }]
        : [],
    )
    .slice(0, 64);
  const all = limits(config, live, p.trust, providers(live, p), recipes, now);
  if (all.length > 0) {
    report.limits = all.map(({ paused, recipes: rs, ...rest }) => ({
      ...rest,
      ...(paused ? { paused } : {}),
      ...(rs.length > 0 ? { recipes: rs } : {}),
    }));
  }
  const spent = budgets(config, live, now);
  if (spent.length > 0) report.budgets = spent;
}

/** One line of at most 200 characters from a plain reason: controls become spaces. */
const oneLine = (s: string) =>
  [
    ...s
      .replace(/\p{Cc}+/gu, " ")
      .replace(/ +/g, " ")
      .trim(),
  ]
    .slice(0, 200)
    .join("");

/**
 * The budgets of the catalog's agents that have the `api_key` setting, from
 * the ledger: only amounts, the expiry and the plain off reason. The setting's
 * Keychain service name and any key stay out. An agent without the setting
 * has no entry. `forecast` (USD left at the expiry at the present rate) is
 * there only when the expiry is ahead.
 */
export function budgets(config: string, c: Cached | undefined, now: number): Budget[] {
  if (c === undefined) return [];
  const out: Budget[] = [];
  for (const a of c.catalog.agents) {
    if (a.api_key === undefined) continue;
    const s = budgetState(config, a.name, a.api_key, now);
    const b: Budget = {
      agent: a.name,
      budget_usd: s.budget,
      spent_usd: s.spent,
      estimated_usd: Math.min(s.estimated, s.spent),
      left_usd: Math.max(0, s.left),
      spend_rate_usd_per_hour: s.rate,
    };
    if (s.expires_at !== null) {
      b.expires_at = s.expires_at;
      const hours = (s.expires_at * 1000 - now) / 3_600_000;
      if (hours > 0) b.forecast = Math.round((s.left - s.rate * hours) * 100) / 100;
    }
    if (s.off !== null) b.off = oneLine(s.off.reason) || "switched off";
    out.push(b);
  }
  return out.slice(0, 32);
}

/** Unix seconds as the record of a Run keeps them: `YYYY-MM-DD HH:MM UTC`. */
export const utcText = (secs: number) =>
  `${new Date(secs * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** Unix seconds in the local zone with its offset at that moment: `YYYY-MM-DD HH:MM -08:00`. */
export function localText(secs: number, zone?: string): string {
  const d = new Date(secs * 1000);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );
  const off = (parts.timeZoneName ?? "GMT").replace("GMT", "") || "+00:00";
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${off}`;
}

/** One line to the worker's log (no line end). */
export type Log = (line: string) => void;

const quiet: Log = () => {};

/**
 * Try the ACP adapters of `provider`: "saved" when one gave a figure (stored,
 * logged as the acp path); "old" when the old path must run (no adapter, or
 * every adapter said method not found or empty pools); "failed" otherwise,
 * as a failed read is treated today (no new fallback).
 */
async function viaAcp(
  config: string,
  provider: "codex" | "claude",
  all: Adapter[],
  log: Log,
): Promise<"saved" | "old" | "failed"> {
  let result: "old" | "failed" = "old";
  for (const a of all.filter((x) => x.provider === provider)) {
    const r = await readAcp(a, Date.now());
    if (r.kind === "figure") {
      save(config, provider, r.week);
      log(`limits: ${provider} week read through acp`);
      return "saved";
    }
    if (r.kind === "failed" || r.kind === "none") result = "failed";
  }
  return result;
}

/** After a program `argv` ran: keep the week it reported and, for Codex, read the week again. */
export async function after(
  config: string,
  argv: string[],
  week: Seen | undefined,
  v: (k: string) => string | undefined,
  adapters: Adapter[] = [],
  log: Log = quiet,
): Promise<void> {
  const tool = toolOf(argv);
  if (tool === undefined) return;
  if (week !== undefined) save(config, tool, week);
  if (tool === "codex") await reread(config, v, undefined, adapters, log);
}

/**
 * Read the Codex week now: first through the ACP adapters; when there is none,
 * or they have no `quota/status` or no pools, by the Codex app server, where
 * the first program that answers is the one; by default the routing file's,
 * then the PATH's (the worker passes its own order: worker-limits-codex.ts).
 */
export async function reread(
  config: string,
  v: (k: string) => string | undefined,
  programs?: string[],
  adapters: Adapter[] = [],
  log: Log = quiet,
): Promise<boolean> {
  const acp = await viaAcp(config, "codex", adapters, log);
  if (acp !== "old") return acp === "saved";
  for (const program of programs ?? codexPrograms(config, v)) {
    const seen = await codex(program, Date.now(), CODEX_READ_MS);
    if (seen !== undefined) {
      save(config, "codex", seen);
      log("limits: codex week read through app-server");
      return true;
    }
  }
  return false;
}

/**
 * Read the Claude week now: first through the ACP adapters, else with a
 * minimal turn: the first of `programs` that answers is the one
 * (worker-limits-claude.ts gives the order). When none does, the stored figure
 * and its time stay as they were.
 */
export async function rereadClaude(
  config: string,
  _v: (k: string) => string | undefined,
  programs: string[],
  adapters: Adapter[] = [],
  log: Log = quiet,
): Promise<boolean> {
  const acp = await viaAcp(config, "claude", adapters, log);
  if (acp !== "old") return acp === "saved";
  for (const program of programs) {
    const seen = await claudeProbe(program, Date.now(), CLAUDE_READ_MS);
    if (seen !== undefined) {
      save(config, "claude", seen);
      log("limits: claude week read through minimal turn");
      return true;
    }
  }
  return false;
}
