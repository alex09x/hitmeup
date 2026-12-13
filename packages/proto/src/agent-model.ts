/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A model of an agent and its list price (crates/hitmeup-proto/src/agent-model.rs).

import { z } from "zod";
import { DESCRIPTION_MAX, textLine } from "./agent-text.ts";

/** Upper bound of a price, USD per million tokens. */
export const PRICE_MAX = 100_000;
/** At most this many other names of one model. */
export const ALIASES_MAX = 8;

const money = (v: number) => Number.isFinite(v) && v >= 0 && v <= PRICE_MAX;

/** A model id: one word of at most 120 characters, no control characters. */
export function modelId(s: string): boolean {
  const chars = [...s];
  return chars.length > 0 && chars.length <= 120 && !/[\s\p{Cc}]/u.test(s);
}

/** USD per million tokens. */
export const AgentPrice = z.strictObject({ input_usd: z.number(), output_usd: z.number() });

export const AgentModelShape = z.strictObject({
  id: z.string(),
  enabled: z.boolean(),
  description: z.string().default(""),
  price: AgentPrice.optional(),
  /** Other names the agent's model switch takes for this model. */
  aliases: z.array(z.string()).default(() => []),
  /** The agent no longer offers this model (set by the connection check). */
  gone: z.boolean().default(false),
});
export type AgentModel = z.infer<typeof AgentModelShape>;

/** The first rule `m` breaks, in the Rust order and words; undefined if none. */
export function modelError(m: AgentModel): string | undefined {
  if (!modelId(m.id)) return "The model id is one word of at most 120 characters.";
  if (
    m.aliases.length > ALIASES_MAX ||
    m.aliases.some((a, i) => !modelId(a) || a === m.id || m.aliases.slice(0, i).includes(a))
  ) {
    return "A model has at most 8 other names, each one word, listed once.";
  }
  if (!textLine(m.description, DESCRIPTION_MAX)) {
    return "The description is one line of at most 500 characters.";
  }
  if (m.price && (!money(m.price.input_usd) || !money(m.price.output_usd))) {
    return "A price is a finite number from 0 to 100000.";
  }
  return undefined;
}
