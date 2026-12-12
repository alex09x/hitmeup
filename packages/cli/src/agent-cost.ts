/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Run's cost in the dollar ledger. When an agent invocation of a catalog
// agent with the `api_key` setting ends (finished, failed or stopped), its cost
// is charged once under a key of the invocation, so a Run adopted again after
// a worker restart or a handover is not charged twice. An agent without the
// setting never touches the ledger. The calculation is agent-cost-calc.ts.

import { chargeOnce } from "./agent-budget.ts";
import { type Charge, chargeOf, priceOf, type RunUsage } from "./agent-cost-calc.ts";
import { UNKNOWN_RUN_USD } from "./route-api-config.ts";
import { loadRouting } from "./route-config.ts";
import { loadCatalog } from "./worker-catalog.ts";

/** Which catalog agent a Run's invocation is, and the model it was given. */
export interface Billing {
  agent: string;
  model?: string | undefined;
}

/** The billing of a chosen command: only a catalog agent has one. */
export function billingOf(c: {
  agent?: string;
  route?: { model: string };
}): { billing: Billing } | Record<string, never> {
  if (c.agent === undefined) return {};
  return { billing: { agent: c.agent, ...(c.route ? { model: c.route.model } : {}) } };
}

/**
 * Charge the invocation `key` of `b` with what it `usage` says. Returns the
 * charge when this call charged it; undefined when the agent has no API-key
 * setting, the catalog is not readable, or the invocation was charged before.
 */
export function recordRun(
  config: string,
  b: Billing,
  key: string,
  usage: RunUsage | undefined,
  now: number,
): Charge | undefined {
  const agent = loadCatalog(config)?.catalog.agents.find((a) => a.name === b.agent);
  if (agent?.api_key === undefined) return undefined;
  const api = loadRouting(config)?.api;
  const charge = chargeOf(
    usage,
    priceOf(agent, b.model, api),
    api?.unknown_run_usd ?? UNKNOWN_RUN_USD,
  );
  return chargeOnce(config, agent.name, key, charge.usd, now, charge.estimated)
    ? charge
    : undefined;
}
