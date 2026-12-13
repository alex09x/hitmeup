/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The threshold and the "not taken" flag of a provider, by role, with the
// choice's own rule (crates/hmu/src/route_limits_roles.rs): only agents of
// the pool the choice looks at count (route-pool.ts: not of the builder's
// family for a review, with a free place), and the lowest of their
// thresholds decides. A review is judged for every builder family there may
// be, since the report does not know which: the report shows the strictest
// of them (the highest threshold, and paused when any builder's review would
// be refused), never a milder one.

import { limitKey } from "./limit-key.ts";
import { FLOOR } from "./route-config.ts";
import { floorOf } from "./route-floor.ts";
import { pool } from "./route-pool.ts";
import { type Cached, eligible } from "./worker-catalog.ts";
import type { Trust } from "./worker-policy.ts";

/** What the choice does on a provider for one role. */
export interface Verdict {
  threshold: number;
  paused: boolean;
}

/** The roles the choice holds back on a week. */
const ROLES = ["shape", "build", "review"] as const;

const held = (left: number | undefined, threshold: number) =>
  left !== undefined && left < threshold;

function eligibleOr(c: Cached, trust: Trust) {
  try {
    return eligible(c, trust);
  } catch {
    return [];
  }
}

/** The lowest threshold among the agents of `tool` in the pool that avoids `avoid`; undefined when there are none. */
function lowest(
  config: string,
  c: Cached,
  trust: Trust,
  tool: string,
  avoid?: string,
): number | undefined {
  let open: ReturnType<typeof pool>["open"];
  try {
    open = pool(config, c, trust, avoid).open;
  } catch {
    return undefined;
  }
  const t = open
    .filter((a) => limitKey(a).key === tool)
    .map((a) => floorOf(a, avoid === undefined ? undefined : "review"));
  return t.length === 0 ? undefined : Math.min(...t);
}

/** The families of the agents that may build, so that may be avoided. */
const families = (c: Cached, trust: Trust) =>
  [...new Set(eligibleOr(c, trust).map((a) => a.family.toLowerCase()))].sort();

/**
 * What the choice does on `tool` for `role` given a week with `left` of it
 * left; undefined: the role goes to no agent of the provider (a chat or the
 * Queue is not held back on a week, and an agent may be full or of the
 * builder's family).
 */
export function verdict(
  config: string,
  c: Cached,
  trust: Trust,
  role: string,
  tool: string,
  left: number | undefined,
): Verdict | undefined {
  let threshold: number | undefined;
  if (role === "review") {
    const all = families(c, trust)
      .map((f) => lowest(config, c, trust, tool, f))
      .filter((t): t is number => t !== undefined);
    threshold = all.length === 0 ? undefined : Math.max(...all);
  } else if (role === "shape" || role === "plan" || role === "build") {
    threshold = lowest(config, c, trust, tool);
  }
  return threshold === undefined ? undefined : { threshold, paused: held(left, threshold) };
}

/**
 * The provider as a whole: the lowest threshold over the roles that go to it,
 * and paused only when every such role is. With no role that goes to it, the
 * lowest threshold of its eligible agents (or the floor), never paused.
 */
export function overall(
  config: string,
  c: Cached,
  trust: Trust,
  tool: string,
  left: number | undefined,
): Verdict {
  const all = ROLES.map((r) => verdict(config, c, trust, r, tool, left)).filter(
    (v): v is Verdict => v !== undefined,
  );
  if (all.length > 0) {
    return {
      threshold: Math.min(...all.map((v) => v.threshold)),
      paused: all.every((v) => v.paused),
    };
  }
  const t = eligibleOr(c, trust)
    .filter((a) => limitKey(a).key === tool)
    .map((a) => a.weekly_threshold ?? FLOOR);
  return { threshold: t.length === 0 ? FLOOR : Math.min(...t), paused: false };
}
