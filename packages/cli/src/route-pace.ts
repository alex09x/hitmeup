/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The pace of a provider's weekly limit, from its samples: how fast the week
// is spent, what would be left at the reset (signed, never clamped) and the
// correction that adds to Jev's probability. Pure: no files, `now` is given.

import type { Sample } from "./route-quota.ts";

const HOUR_MS = 3600 * 1000;
const WEEK_MS = 7 * 24 * HOUR_MS;

/** The least span, in hours, a pace needs: no setting goes below it (6 minutes). */
export const MIN_SPAN_FLOOR_HOURS = 0.1;

/** The pace of one provider. */
export interface PaceOf {
  /** Share of the week spent per hour, 0 or more. */
  rate: number;
  /** Signed: negative when resets_at is already past. */
  hours_to_reset: number;
  /** Hours until the week is empty at this rate; undefined when the rate is 0. */
  hours_to_empty: number | undefined;
  /** weekly_left - rate * hours_to_reset: negative when the limit is empty before the reset. */
  forecast: number;
  /** The newest weekly_left the pace is built on. */
  weekly_left: number;
}

/** The samples of the week the newest one belongs to, oldest first. */
export function weekSamples(samples: Sample[]): Sample[] {
  const sorted = [...samples].sort((a, b) => a.at - b.at);
  const newest = sorted.at(-1);
  if (newest === undefined || newest.resets_at === null) return [];
  const began = newest.resets_at * 1000 - WEEK_MS;
  return sorted.filter((s) => s.at >= began);
}

/**
 * The pace of a provider from its samples; undefined: no pace. The samples
 * must span at least max(minSpanHours, floor) and weekly_left must differ
 * over that span, so two readings seconds apart say nothing.
 */
export function paceOf(
  samples: Sample[],
  now: number,
  windowHours: number,
  minSpanHours: number = MIN_SPAN_FLOOR_HOURS,
): PaceOf | undefined {
  const week = weekSamples(samples);
  const newest = week.at(-1);
  if (week.length < 2 || newest === undefined || newest.resets_at === null) return undefined;
  const windowStart = now - windowHours * HOUR_MS;
  let start = week[0] as Sample;
  for (const s of week) if (s.at <= windowStart) start = s;
  const hours = (newest.at - start.at) / HOUR_MS;
  if (!(hours >= Math.max(minSpanHours, MIN_SPAN_FLOOR_HOURS))) return undefined;
  if (start.weekly_left === newest.weekly_left) return undefined;
  const rate = Math.max(0, (start.weekly_left - newest.weekly_left) / hours);
  const toReset = (newest.resets_at * 1000 - now) / HOUR_MS;
  return {
    rate,
    hours_to_reset: toReset,
    hours_to_empty: rate > 0 ? newest.weekly_left / rate : undefined,
    forecast: newest.weekly_left - rate * toReset,
    weekly_left: newest.weekly_left,
  };
}

/** What a provider without a pace would show if it spent its week evenly: the comparison on what exists. */
export function evenPace(weeklyLeft: number, resetsAt: number, now: number): PaceOf {
  const toReset = (resetsAt * 1000 - now) / HOUR_MS;
  const rate = 1 / 168;
  return {
    rate,
    hours_to_reset: toReset,
    hours_to_empty: weeklyLeft / rate,
    forecast: weeklyLeft - toReset / 168,
    weekly_left: weeklyLeft,
  };
}

/** The pace of a dollar budget: it never resets, so the only date is the expiry of the bonus. */
export interface BudgetPace {
  /** USD per hour over the pace window. */
  rate: number;
  left: number;
  /** Hours until the budget is empty at this rate; undefined when the rate is 0. */
  hours_to_empty: number | undefined;
  /** Hours to expires_at (signed); undefined without an expiry. */
  hours_to_expiry: number | undefined;
  /** left - rate * hours_to_expiry: positive is bonus that will go unused; undefined without an expiry. */
  forecast: number | undefined;
}

/** The pace of a budget with `left` USD spending `rate` USD per hour; `expiresAt` in unix seconds or null. */
export function budgetPace(
  left: number,
  rate: number,
  expiresAt: number | null,
  now: number,
): BudgetPace {
  const toExpiry = expiresAt === null ? undefined : (expiresAt * 1000 - now) / HOUR_MS;
  return {
    rate,
    left,
    hours_to_empty: rate > 0 ? left / rate : undefined,
    hours_to_expiry: toExpiry,
    forecast: toExpiry === undefined ? undefined : left - rate * toExpiry,
  };
}

/**
 * The correction of a budget pace, within `weight`: no expiry (no forecast)
 * or an expiry already past gives 0; bonus that will go unused raises, a
 * budget that runs out before the expiry lowers.
 */
export function budgetCorrection(pace: BudgetPace, weight: number): number {
  const { forecast, hours_to_expiry: expiry, hours_to_empty: empty, left } = pace;
  if (forecast === undefined || expiry === undefined || expiry <= 0) return 0;
  if (forecast > 0 && left > 0) return (weight * (forecast / left)) / (1 + expiry / 24);
  if (forecast < 0 && empty !== undefined) {
    const e = Math.max(0, empty);
    return (-weight * (1 - e / expiry)) / (1 + e / 24);
  }
  return 0;
}

/** The correction for a pace, scaled by `weight`; 0 for no pace. */
export function correction(pace: PaceOf | undefined, weight: number): number {
  if (pace === undefined) return 0;
  const { forecast, hours_to_reset: reset, hours_to_empty: empty } = pace;
  if (forecast > 0) return (weight * forecast) / (1 + Math.max(0, reset) / 24);
  if (forecast < 0 && empty !== undefined && reset > 0) {
    const e = Math.max(0, empty);
    return (-weight * (1 - e / reset)) / (1 + e / 24);
  }
  return 0;
}
