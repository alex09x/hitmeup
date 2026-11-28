/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A small in-memory fixed-window rate limiter for auth endpoints
// (hitmeup-server limiter.rs). Each limiter has a per-key budget and a
// global budget per window. A key is only stored when the global budget
// admits the hit, so at most `globalMax` keys are made per window: memory is
// bounded however many distinct keys an attacker sends.

import { ApiError } from "@hitmeup/proto";

/** Longest key stored; longer keys are cut (callers validate first). */
const MAX_KEY = 128;

export interface Limiter {
  perKey: number;
  globalMax: number;
  windowMs: number;
  global: [start: number, hits: number];
  keys: Map<string, [start: number, hits: number]>;
}

/** At most `perKey` hits per key and `globalMax` hits overall per `windowMs`. */
export const newLimiter = (perKey: number, globalMax: number, windowMs: number): Limiter => ({
  perKey,
  globalMax,
  windowMs,
  global: [0, 0],
  keys: new Map(),
});

const limited = (waitMs: number) =>
  new ApiError("rate_limit.auth", "Too many attempts.")
    .withHint("Wait and try again.")
    .retryAfter(Math.max(Math.trunc(waitMs / 1000), 1));

/** Count a hit for `key` at `now`; throws `rate_limit.auth` when over a budget. */
export function hit(l: Limiter, raw: string, now: number): void {
  const key = [...raw].slice(0, MAX_KEY).join("");
  const w = l.windowMs;
  if (now - l.global[0] >= w) {
    l.global = [now, 0];
    // A new window: buckets older than one window are dead.
    for (const [k, [start]] of l.keys) if (now - start >= w) l.keys.delete(k);
  }
  const e = l.keys.get(key);
  if (e !== undefined) {
    if (now - e[0] >= w) {
      e[0] = now;
      e[1] = 0;
    }
    if (e[1] >= l.perKey) throw limited(e[0] + w - now);
  }
  if (l.global[1] >= l.globalMax) throw limited(l.global[0] + w - now);
  l.global[1] += 1;
  const bucket = l.keys.get(key) ?? [now, 0];
  bucket[1] += 1;
  l.keys.set(key, bucket);
}

/** Rate limits of the auth endpoints. */
export interface AuthLimits {
  /** Device decisions: 10 a minute per browser device, 120 in all. */
  decisions: Limiter;
  /** Recovery attempts: 5 per username in 10 minutes, 30 in all. */
  recovery: Limiter;
  /** Sign-in and setup starts: 20 a minute per username, 120 in all. */
  begins: Limiter;
  /** Agent enrollment and sign-in challenges: 30 a minute per agent, 600 in all. */
  agentAuth: Limiter;
  /** Every agent enrollment and sign-in challenge, before any lookup: 1,200 a minute. */
  agentAuthGate: Limiter;
}

export const authLimits = (): AuthLimits => ({
  decisions: newLimiter(10, 120, 60_000),
  recovery: newLimiter(5, 30, 600_000),
  begins: newLimiter(20, 120, 60_000),
  agentAuth: newLimiter(30, 600, 60_000),
  agentAuthGate: newLimiter(1200, 1200, 60_000),
});
