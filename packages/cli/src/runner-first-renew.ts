/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The first renewal of a Run just claimed (Runner.take): it must be confirmed
// before the Run's lease (or a replay's tail of it) runs out. A handover or a
// preserve does not wait for it, nor fails with it: the Run is marked to begin
// again (doRun) before the renewal is left, so the next worker renews it and
// starts it anew with its end key and fence rather than settling it as
// interrupted.

import type { Runner } from "./runner.ts";
import { renew } from "./runner-settle.ts";
import type * as kept from "./runner-state.ts";

/**
 * What the first renewal came to: true (renewed), false (the Run is gone),
 * "stop" (a stop came first), "held" (a handover or a preserve came first, or
 * is asked for when the renewal is late or fails), or "late" (no answer by
 * `renewBy`, a `performance.now()` time).
 */
export type FirstRenewal = boolean | "stop" | "held" | "late";

/** Renew `k` once, racing the Runner's stop, handover and preserve and the deadline `renewBy`. */
export async function firstRenewal(
  r: Runner,
  k: kept.Kept,
  renewBy: number,
): Promise<FirstRenewal> {
  const held = () => r.stop.isPreserving || r.stop.isHandingOver;
  const renewed = await Promise.race([
    renew(r, k).catch((e: unknown) => {
      if (held()) return "held" as const;
      throw e;
    }),
    r.stop.stopped().then(() => "stop" as const),
    r.stop.handingOver().then(() => "held" as const),
    r.stop.preserved().then(() => "held" as const),
    Bun.sleep(Math.max(renewBy - performance.now(), 0)).then(() => "late" as const),
  ]);
  return renewed === "late" && held() ? "held" : renewed;
}
