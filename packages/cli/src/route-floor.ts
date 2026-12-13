/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The floor refusal of the choice, in one place: an agent whose stored week
// is under its own weekly threshold (else FLOOR) takes no work. The choice
// (route-catalog.ts) and the limits report (agent-limits-report.ts) both call
// floorHold, so the report says `held` exactly when the choice refuses.

import type { Agent } from "@hitmeup/proto";
import { limitKey } from "./limit-key.ts";
import { FLOOR } from "./route-config.ts";
import { held, localText, utcText } from "./route-limits.ts";
import { type Quota, stored } from "./route-quota.ts";

/**
 * Why an agent takes no work. Only "floor" is a real hold today: the routing
 * has no budget hold and the pace only reorders candidates; the other reasons
 * are kept for a later hold.
 */
export type HoldReason = "floor" | "budget" | "pace";

/** A hold: its reason and the refusal line for the console (local time) and the record (UTC). */
export interface Hold {
  reason: HoldReason;
  said: string;
  kept: string;
}

/** The stored week of `a`'s provider, and the hold when its threshold refuses it. */
export interface Floor {
  quota: Quota | undefined;
  hold?: Hold;
}

/** The threshold of `a` as a share 0..1: its own, else FLOOR. */
export const floorOf = (
  a: Pick<Agent, "weekly_threshold" | "review_weekly_threshold">,
  role?: string,
) => (role === "review" ? a.review_weekly_threshold : undefined) ?? a.weekly_threshold ?? FLOOR;

/**
 * The stored week of `a`'s provider and, when it is under `a`'s threshold, the floor hold.
 * An API agent has no weekly threshold and no week of its own (its rule is the floor of its
 * budget, agent-budget.ts): no week and no hold, even when a subscription of the same
 * provider has a stored week under the same key.
 */
export function floorHold(config: string, a: Agent, now: number, role?: string): Floor {
  if (a.api_key !== undefined) return { quota: undefined };
  const q = stored(config, limitKey(a).key, now);
  const floor = floorOf(a, role);
  if (q === undefined || !held(q.weekly_left, floor)) return { quota: q };
  const text = (until?: string) =>
    `the ${a.name} weekly limit has ${(q.weekly_left * 100).toFixed(0)} % left${until !== undefined ? ` until ${until}` : ""}, under the floor of ${(floor * 100).toFixed(0)} %`;
  const r = q.resets_at;
  return {
    quota: q,
    hold: {
      reason: "floor",
      said: text(r === null ? undefined : localText(r)),
      kept: text(r === null ? undefined : utcText(r)),
    },
  };
}
