/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import type { ReviewRouting } from "@hitmeup/proto";
import { loadRouting, REVIEW_FALLBACK_SECONDS } from "./route-config.ts";
import { floorHold, floorOf } from "./route-floor.ts";
import { usable } from "./route-gone.ts";
import { pool } from "./route-pool.ts";
import type { Cached } from "./worker-catalog.ts";
import type { Trust } from "./worker-policy.ts";

export function reviewRouting(config: string, c: Cached, trust: Trust, now: number): ReviewRouting {
  const fallback_seconds = loadRouting(config)?.review_fallback_seconds ?? REVIEW_FALLBACK_SECONDS;
  let p: ReturnType<typeof pool>;
  try {
    p = pool(config, c, trust, undefined, now);
  } catch {
    return { fallback_seconds, agents: [] };
  }
  const free = new Set(p.open.map((a) => a.name));
  return {
    fallback_seconds,
    agents: [
      ...p.kept.map((a) => {
        const { quota, hold } = floorHold(config, a, now, "review");
        return {
          agent: a.name,
          family: a.family,
          models: a.models.filter((m) => usable(a.name, m)).map((m) => m.id),
          free: free.has(a.name),
          ...(hold !== undefined && quota !== undefined
            ? {
                quota: {
                  threshold: floorOf(a, "review"),
                  left: quota.weekly_left,
                  resets_at: quota.resets_at,
                },
              }
            : {}),
        };
      }),
      ...p.shut.map(({ agent, why }) => ({
        agent: agent.name,
        family: agent.family,
        models: agent.models.filter((m) => usable(agent.name, m)).map((m) => m.id),
        free: false,
        closed: why.slice(0, 300),
      })),
    ],
  };
}
