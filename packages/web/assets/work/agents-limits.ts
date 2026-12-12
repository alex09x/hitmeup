/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The limits of an agent as lines of text, and the summary over the agents
// of a machine. Wording and rounding follow route-text: times in the
// viewer's zone, "in N h" for what is ahead.
import {el} from "./ui.mjs";
import type {Agent, AgentLimits, KeyBudgetLimits, SubscriptionLimits} from "./agents-api.ts";

const local = (seconds: number) => new Date(seconds * 1000).toLocaleString();
const round = (v: number, places = 1) => Number(v.toFixed(places));
const pct = (v: number) => round(v) + " %";
const usd = (v: number) => "$" + round(v, 2);
const hoursText = (h: number) => round(h) + " h";

// "in 31 h" for a time ahead, "passed" for one behind.
export function inHours(seconds: number, nowMs: number): string {
  const h = (seconds * 1000 - nowMs) / 3600000;
  return h <= 0 ? "passed" : "in " + Math.max(1, Math.round(h)) + " h";
}

export function forecastText(s: SubscriptionLimits): string | null {
  if (s.forecast_left === null) return null;
  const left = "Forecast at the reset: " + pct(s.forecast_left) + " left";
  if (s.forecast_kind === "burns_out") return left + " · burns out: the balance is left over at the reset";
  if (s.forecast_kind === "runs_out_early") {
    return left + " · runs out" + (s.forecast_hours !== null ? " " + hoursText(s.forecast_hours) + " early" : " before the reset");
  }
  return left;
}

export function subscriptionLines(s: SubscriptionLimits, nowMs: number): string[] {
  const lines = ["Weekly limit: " + pct(s.weekly_left) + " left"];
  if (s.resets_at !== null) lines.push("Resets " + local(s.resets_at) + " · " + inHours(s.resets_at, nowMs));
  if (s.pace_per_hour !== null) lines.push("Recent pace: " + pct(s.pace_per_hour) + " of the week per hour");
  const f = forecastText(s);
  if (f) lines.push(f);
  if (s.floor !== null) lines.push("Floor: takes no work under " + pct(s.floor) + " left");
  return lines;
}

const REASONS: Record<string, string> = {credit_ended: "credit ended", bad_key: "wrong key"};
export function keyLines(k: KeyBudgetLimits): string[] {
  const money: string[] = [];
  if (k.budget_usd !== null) money.push("Budget " + usd(k.budget_usd));
  if (k.spent_usd !== null) money.push("spent " + usd(k.spent_usd));
  if (k.left_usd !== null) money.push("left " + usd(k.left_usd));
  const lines = money.length ? [money.join(" · ")] : [];
  if (k.rate_usd_per_hour !== null) lines.push("Spend rate: " + usd(k.rate_usd_per_hour) + " per hour");
  if (k.bonus_until !== null) lines.push("Bonus until " + local(k.bonus_until));
  lines.push(k.state === "off" ? "Key switched off" + (k.off_reason ? ": " + (REASONS[k.off_reason] || k.off_reason) : "") : "Key working");
  return lines;
}

const list = (pairs: Array<[string, number]>) => pairs.map(([k, n]) => k + " " + n).join(", ");
export function runLines(l: AgentLimits): string[] {
  const r = l.runs_24h;
  if (!r) return [];
  const lines = ["Runs in 24 h: " + r.total];
  if (r.by_role.length) lines.push("By role: " + list(r.by_role));
  if (r.by_project.length) lines.push("By project: " + list(r.by_project));
  return lines;
}

export function limitLines(l: AgentLimits, nowMs: number): string[] {
  return [...(l.subscription ? subscriptionLines(l.subscription, nowMs) : []), ...(l.key_budget ? keyLines(l.key_budget) : []), ...runLines(l)];
}

// The limits block of one card; nothing at all when the agent has no report.
export function limitsBlock(a: Agent, nowMs = Date.now()): HTMLElement | null {
  const l = a.limits;
  if (!l) return null;
  const block = el("div", "stack agent-limits");
  block.append(el("h4", "h3", "Limits"));
  for (const line of limitLines(l, nowMs)) block.append(el("p", "note agent-limit", line));
  if (l.held) block.append(el("p", "agent-held", "Takes no work: " + l.held.text));
  return block;
}

// The summary over the agents of a machine: how many are held back and the
// shared totals. Nothing when no agent reported.
export function summaryText(agents: Agent[]): string | null {
  const known = agents.filter(a => a.limits);
  if (!known.length) return null;
  const held = known.filter(a => a.limits?.held);
  const parts = [held.length + " of " + agents.length + " agents held back" + (held.length ? ": " + held.map(a => a.name).join(", ") : "")];
  const total = known.reduce((n, a) => n + (a.limits?.runs_24h?.total ?? 0), 0);
  parts.push("Runs in 24 h: " + total);
  const weekly = known.flatMap(a => a.limits?.subscription ? [a.limits.subscription.weekly_left] : []);
  if (weekly.length) parts.push("weekly left " + weekly.map(pct).join(", "));
  const keys = known.flatMap(a => a.limits?.key_budget ? [a.limits.key_budget] : []);
  const left = keys.flatMap(k => k.left_usd !== null ? [k.left_usd] : []);
  if (left.length) parts.push("left on keys " + usd(left.reduce((x, y) => x + y, 0)));
  const rate = keys.flatMap(k => k.rate_usd_per_hour !== null ? [k.rate_usd_per_hour] : []);
  if (rate.length) parts.push("keys spend " + usd(rate.reduce((x, y) => x + y, 0)) + " per hour");
  return parts.join(" · ");
}

export function summaryBlock(agents: Agent[]): HTMLElement | null {
  const text = summaryText(agents);
  return text ? el("p", "note agent-summary", text) : null;
}
