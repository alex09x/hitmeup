/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What one agent invocation costs in USD, as a pure calculation: the cost the
// agent reported, else its tokens times the model price per million tokens (the
// catalog's price first, then the machine settings' `api.prices`), else the
// settings' conservative charge for an unknown run, marked as an estimate. An
// unknown cost is never zero.

import type { Agent } from "@hitmeup/proto";
import type { ApiConfig, ApiPrice } from "./route-api-config.ts";

/** What an agent's output said of its invocation; every part may be missing. */
export interface RunUsage {
  /** The cost USD the agent reported. */
  cost_usd?: number;
  input_tokens?: number;
  output_tokens?: number;
}

/** What to charge: `estimated` marks a guessed amount, and `note` says so on the Run. */
export interface Charge {
  usd: number;
  estimated: boolean;
  note?: string;
}

const known = (v: number | undefined): v is number =>
  v !== undefined && Number.isFinite(v) && v >= 0;

/** The price of `model` of `agent`: the catalog's, else the settings' table; undefined: none. */
export function priceOf(
  agent: Agent,
  model: string | undefined,
  api: ApiConfig | undefined,
): ApiPrice | undefined {
  if (model === undefined) return undefined;
  const m = agent.models.find((x) => x.id === model || x.aliases.includes(model));
  if (m?.price !== undefined) return m.price;
  return api?.prices[model] ?? (m === undefined ? undefined : api?.prices[m.id]);
}

/** The charge of an invocation with `usage`, at `price`, or `unknownUsd` when nothing is known. */
export function chargeOf(
  usage: RunUsage | undefined,
  price: ApiPrice | undefined,
  unknownUsd: number,
): Charge {
  if (known(usage?.cost_usd)) return { usd: usage.cost_usd, estimated: false };
  const input = known(usage?.input_tokens) ? usage.input_tokens : 0;
  const output = known(usage?.output_tokens) ? usage.output_tokens : 0;
  const priced =
    (input === 0 || known(price?.input_usd)) && (output === 0 || known(price?.output_usd));
  if (input + output > 0 && priced) {
    const usd = (input * (price?.input_usd ?? 0)) / 1e6 + (output * (price?.output_usd ?? 0)) / 1e6;
    return { usd, estimated: false };
  }
  const why =
    usage === undefined || input + output === 0
      ? "the agent reported no cost and no usage"
      : "the agent reported no cost and its model has no price";
  return {
    usd: unknownUsd,
    estimated: true,
    note: `The cost of this Run is an estimate: ${unknownUsd} USD was charged because ${why}.`,
  };
}
