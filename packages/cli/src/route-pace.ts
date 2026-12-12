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

/** The pace of a provider from its samples; undefined: no pace. */
export function paceOf(samples: Sample[], now: number, windowHours: number): PaceOf | undefined {
  const week = weekSamples(samples);
  const newest = week.at(-1);
  if (week.length < 2 || newest === undefined || newest.resets_at === null) return undefined;
  const windowStart = now - windowHours * HOUR_MS;
  let start = week[0] as Sample;
  for (const s of week) if (s.at <= windowStart) start = s;
  const hours = (newest.at - start.at) / HOUR_MS;
  if (!(hours > 0)) return undefined;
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
