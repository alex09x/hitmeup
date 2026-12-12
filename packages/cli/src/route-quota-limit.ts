/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The week a turn error with the ACP quota code says: the limit is exhausted
// until `data.resetsAt`. Kept next to claudeErrorWeek (route-quota.ts).

import type { Seen } from "./route-quota.ts";

/** The JSON-RPC error code of a turn refused because a quota is exhausted. */
export const QUOTA_EXHAUSTED = -32003;

type J = Record<string, unknown>;
const o = (v: unknown): J =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as J) : {};

/**
 * The exhausted week of a JSON-RPC error with code -32003: weekly_left 0 and
 * resets_at = `data.resetsAt` (an ISO date, stored in unix seconds like
 * snapshotWeek). `data.poolId` and `data.meterId` may be there but are not
 * needed. No `resetsAt` (or one that is no date), no week.
 */
export function quotaErrorWeek(error: unknown, now: number): Seen | undefined {
  const e = o(error);
  if (e.code !== QUOTA_EXHAUSTED) return undefined;
  const r = o(e.data).resetsAt;
  const t = typeof r === "string" ? Date.parse(r) : Number.NaN;
  if (!Number.isFinite(t)) return undefined;
  return { weekly_left: 0, resets_at: Math.floor(t / 1000), at: now };
}
