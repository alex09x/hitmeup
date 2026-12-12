/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The `api` section of the machine's routing file: the agents that run on an
// API key with a dollar budget, brought into the catalog by the import, and
// the prices and the unknown-run charge the budget ledger uses. The owner
// writes it; no service name or model of an installation is in the code.

import { agentName, BUDGET_DEFAULT_USD, BUDGET_MAX_USD, keychainOk, label } from "@hitmeup/proto";
import { z } from "zod";

export const UNKNOWN_RUN_USD = 2;

/** US dollars per million tokens. */
export const ApiPrice = z.strictObject({
  input_usd: z.number().optional(),
  output_usd: z.number().optional(),
});
export type ApiPrice = z.infer<typeof ApiPrice>;

export const ApiAgentModel = z.strictObject({
  id: z.string(),
  price: ApiPrice.optional(),
});

export const ApiAgent = z.strictObject({
  name: z.string(),
  tool: z.enum(["claude-code", "codex"]),
  family: z.string(),
  keychain: z.string(),
  budget_usd: z.number().default(BUDGET_DEFAULT_USD),
  expires_at: z.number().optional(),
  parallel: z.number(),
  models: z.array(ApiAgentModel).default(() => []),
});
export type ApiAgent = z.infer<typeof ApiAgent>;

export const ApiConfig = z.strictObject({
  agents: z.array(ApiAgent).default(() => []),
  /** Model id to its price per million tokens. */
  prices: z.record(z.string(), ApiPrice).default(() => ({})),
  /** What a Run costs when neither a cost nor a price is known. */
  unknown_run_usd: z.number().default(UNKNOWN_RUN_USD),
});
export type ApiConfig = z.infer<typeof ApiConfig>;

const priceError = (what: string, p: ApiPrice | undefined): string | undefined => {
  for (const v of [p?.input_usd, p?.output_usd]) {
    if (v !== undefined && !(Number.isFinite(v) && v >= 0))
      return `${what} price is a number of dollars per million tokens, 0 or more.`;
  }
  return undefined;
};

/** The first rule `api` breaks, in plain words; undefined if none. */
export function apiConfigError(api: ApiConfig): string | undefined {
  if (!(Number.isFinite(api.unknown_run_usd) && api.unknown_run_usd > 0))
    return "api.unknown_run_usd is a number of dollars above 0.";
  for (const [id, p] of Object.entries(api.prices)) {
    if (id === "") return "api.prices names a model by its id.";
    const e = priceError(`The api.prices entry ${id}:`, p);
    if (e) return e;
  }
  const names = new Set<string>();
  for (const a of api.agents) {
    if (!agentName(a.name)) return "An api agent name is a short label.";
    if (names.has(a.name)) return `The api agent ${a.name} is listed twice.`;
    names.add(a.name);
    if (!label(a.family)) return `The api agent ${a.name} has a family that is a short label.`;
    if (!keychainOk(a.keychain))
      return `The api agent ${a.name} has a Keychain service that is a short label starting with hitmeup-.`;
    if (!(Number.isFinite(a.budget_usd) && a.budget_usd > 0 && a.budget_usd <= BUDGET_MAX_USD))
      return `The api agent ${a.name} has a budget above 0 and at most ${BUDGET_MAX_USD} dollars.`;
    if (a.expires_at !== undefined && !(Number.isInteger(a.expires_at) && a.expires_at > 0))
      return `The api agent ${a.name} has an expiry that is a positive whole number of seconds.`;
    if (!(Number.isInteger(a.parallel) && a.parallel >= 1 && a.parallel <= 64))
      return `The api agent ${a.name} has a parallel limit from 1 to 64.`;
    for (const m of a.models) {
      if (m.id === "") return `The api agent ${a.name} names a model by its id.`;
      const e = priceError(`The model ${m.id} of the api agent ${a.name}:`, m.price);
      if (e) return e;
    }
  }
  return undefined;
}
