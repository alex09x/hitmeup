/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Retention and lifetime durations as people write them: `30m`, `12h`,
// `90d` or `forever` (crates/hitmeup-proto/src/duration.rs).

/** A duration in ms, or null for forever. */
export type Lifetime = number | null;

const DAY = 86_400_000;
const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: DAY };

/** `30m`, `12h`, `90d` (up to 36 500 days) or `forever`; undefined if neither. */
export function parseLifetime(input: string): Lifetime | undefined {
  const s = input.trim().toLowerCase();
  if (s === "forever") return null;
  // Rust parses the number with str::parse::<i64>, which allows a leading +.
  const m = /^\+?([0-9]+)([mhd])$/.exec(s);
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = UNITS[m[2] as string] as number;
  if (n <= 0 || !Number.isSafeInteger(n * unit)) return undefined;
  const ms = n * unit;
  return ms <= 36_500 * DAY ? ms : undefined;
}

/** The shorter of two lifetimes (forever is the longest). */
export function shortest(a: Lifetime, b: Lifetime): Lifetime {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

/** `90d`, `12h`, `30m` or `forever`, in the largest exact unit. */
export function formatLifetime(l: Lifetime): string {
  if (l === null) return "forever";
  if (l % DAY === 0) return `${l / DAY}d`;
  if (l % 3_600_000 === 0) return `${l / 3_600_000}h`;
  return `${Math.floor(l / 60_000)}m`;
}
