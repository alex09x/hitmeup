/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The agents the choice may look at for one Run, before it reads any week
// (crates/hmu/src/route_pool.rs): eligible ones (on, allowed here, connected,
// a model on), none of the family `avoid` (the builder's, for a review), and
// with a free place under the catalog's limits. The choice (route-catalog.ts)
// and the report of the weekly limits (route-limits-roles.ts) both read it,
// so what is reported is what the choice does.

import type { Agent } from "@hitmeup/proto";
import { closed } from "./agent-budget.ts";
import { type Cached, cap, eligible, total } from "./worker-catalog.ts";
import { seatFree } from "./worker-lanes-util.ts";
import type { Trust } from "./worker-policy.ts";

/** The agents that may be looked at, and the first one left out for want of a free place. */
export interface Pool {
  open: Agent[];
  /** Every agent the Run may go to, those without a free place too. */
  kept: Agent[];
  full?: string;
  /** The agents the budget ledger closes (agent-budget.ts), with the reason. */
  shut: { agent: Agent; why: string }[];
}

/** The pool for a Run that avoids the family `avoid`; throws why it is empty before any week is read. */
export function pool(
  config: string,
  c: Cached,
  trust: Trust,
  avoid?: string,
  now = Date.now(),
): Pool {
  if (avoid === "") {
    throw new Error(
      "the family of the build is missing or blank in the hand-off: a review goes to another family than the build, so no agent is chosen",
    );
  }
  const all = eligible(c, trust);
  const same = all.filter(
    (a) => avoid === undefined || a.family.toLowerCase() !== avoid.toLowerCase(),
  );
  const kept: Agent[] = [];
  const shut: Pool["shut"] = [];
  for (const a of same) {
    const why = closed(config, a, now);
    if (why === undefined) kept.push(a);
    else shut.push({ agent: a, why });
  }
  if (same.length === 0 && avoid !== undefined && all.length > 0) {
    throw new Error(
      `no enabled agent of a family other than ${avoid} may review this work: a review goes to another family than the build`,
    );
  }
  const out: Pool = { open: [], kept, shut };
  for (const a of kept) {
    if (seatFree(config, a.name, cap(c, a.name), total(c))) out.open.push(a);
    else out.full ??= a.name;
  }
  return out;
}
