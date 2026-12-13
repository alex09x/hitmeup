/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The stronger agent of an escalated build (no Rust counterpart): when a
// Ticket's reviews failed as often as the setting says, its next build asks
// for the most capable model of the machine's catalog at the highest effort,
// a model other than the one that failed when there is one. Output list price
// is the hint of capability (a model without a price ranks last but is not
// dropped), then the highest effort its agent offers. No Jev: the choice is a rule.
// A lead Run uses the same rule (no failed build to beat) unless the setting
// `lead_model` names its model.

import type { Agent, Effort } from "@hitmeup/proto";
import { at } from "./json.ts";
import { usable } from "./route-gone.ts";

/** The route of the build that failed review, as far as its record says. */
export interface Failed {
  tool?: string;
  model?: string;
  effort?: string;
}

const EFFORT_RANK: Record<Effort, number> = { low: 0, medium: 1, high: 2 };

/** The escalation a hand-off asks for: the failed build's route; undefined when it asks for none. */
export function escalationOf(h: unknown): Failed | undefined {
  const e = at(h, "escalation");
  if (at(e, "stronger") !== true) return undefined;
  const from = at(e, "from");
  const s = (k: string) => (typeof at(from, k) === "string" ? (at(from, k) as string) : undefined);
  const out: Failed = {};
  for (const [k, v] of [
    ["tool", s("tool")],
    ["model", s("model")],
    ["effort", s("effort")],
  ] as const) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** The highest effort `a` offers (-1 when it offers none). */
const topEffort = (a: Agent): number => Math.max(-1, ...a.efforts.map((e) => EFFORT_RANK[e]));

/** What a model costs per million output tokens: the measure of its capability (-1: no price). */
const priceOf = (m: Agent["models"][number]): number => m.price?.output_usd ?? -1;

const norm = (x: string | undefined) => (x ?? "").trim().toLowerCase();
const named = (m: Agent["models"][number], id: string) =>
  norm(id) !== "" && (norm(m.id) === norm(id) || m.aliases.some((x) => norm(x) === norm(id)));

/** Whether model `m` of agent `a` is the failed route's pair (agent name and model id or alias). */
const isFailed = (a: Agent, m: Agent["models"][number], f: Failed) =>
  norm(a.name) === norm(f.tool) && named(m, f.model ?? "");

/**
 * How strong the failed build's agent, model and effort were, in the catalog's
 * terms. Cause of the false 'not in this machine's catalog': the lookup needed
 * both `tool` (the agent name) and `model` to match exactly, so a failed route
 * with no tool or model (the hand-off's `escalation.from` is null when an edit
 * cleared the Ticket's kept candidate, and `escalationOf` then yields an empty
 * Failed) could never match, and a model spelled in another case or with
 * stray spaces missed the catalog id. Now the pair is matched by agent name
 * and by model id or alias (case and spaces ignored); a route with no tool and
 * no model has an unknown strength ([-1, -1]: the most capable agent of the
 * catalog is chosen); only a tool or model that is named and really absent
 * gives undefined (the refusal). With only one half named, that half must exist.
 */
function strengthOf(catalog: Agent[], f: Failed): [price: number, effort: number] | undefined {
  const hasTool = norm(f.tool) !== "";
  const hasModel = norm(f.model) !== "";
  if (!hasTool && !hasModel) return [-1, -1];
  const agents = catalog.filter((x) => !hasTool || norm(x.name) === norm(f.tool));
  const m = agents.flatMap((x) => x.models.filter((y) => !hasModel || named(y, f.model ?? "")))[0];
  if (m === undefined) return agents.length > 0 && !hasModel ? [-1, -1] : undefined;
  const e = f.effort === undefined ? undefined : EFFORT_RANK[f.effort as Effort];
  return [priceOf(m), e ?? -1];
}

/**
 * The (candidate index, model) choices for the escalated build, the strongest
 * first. Price is only a hint of capability: a model is dropped only when both
 * it and the failed one have a price and it is cheaper, or when it is the
 * failed model and the failed effort was already the highest its agent offers
 * (nothing would change). Otherwise the order is: dearer first (an unpriced
 * model after the priced ones), a model other than the failed one before the
 * same model at a higher effort, then the catalog's order. Empty when nothing
 * is left. The failed model's strength is read from `catalog`, the whole
 * catalog of the team (every model, busy or not), never from `agents`, the
 * ones free now; undefined when the failed model is not in the catalog at
 * all (nothing can be called stronger than an unknown one).
 */
export function strongerOrder(
  agents: Agent[],
  f: Failed,
  catalog: Agent[],
): [number, string][] | undefined {
  const was = strengthOf(catalog, f);
  if (was === undefined) return undefined;
  const [price0, effort0] = was;
  const out: { at: number; model: string; price: number; same: boolean }[] = [];
  agents.forEach((a, i) => {
    for (const m of a.models) {
      if (!usable(a.name, m)) continue;
      const price = priceOf(m);
      const same = isFailed(a, m, f);
      if (same && effort0 >= topEffort(a)) continue;
      if (!same && price >= 0 && price0 >= 0 && price < price0) continue;
      out.push({ at: i, model: m.id, price, same });
    }
  });
  out.sort((x, y) => y.price - x.price || Number(x.same) - Number(y.same) || x.at - y.at);
  return out.map((x) => [x.at, x.model]);
}

/** The model a lead Run of hand-off `h` asks for (`lead_model`; "" for the strongest); undefined when `h` is no lead Run. */
export function leadOf(h: unknown): { model: string } | undefined {
  if (at(at(h, "run"), "purpose") !== "lead") return undefined;
  const m = at(h, "model");
  return { model: typeof m === "string" ? m.trim() : "" };
}

/**
 * The (candidate index, model) choices of a lead Run among `agents` (the ones
 * free now), in order. With `model` set (the setting `lead_model`): every
 * enabled model of that id or alias, in the catalog's order. Empty: every
 * model by the stronger-agent rule with no failed build to beat, so the most
 * capable (dearest) first. The lead always runs at the highest effort.
 */
export function leadOrder(agents: Agent[], catalog: Agent[], model: string): [number, string][] {
  if (model === "") return strongerOrder(agents, {}, catalog) ?? [];
  const out: [number, string][] = [];
  agents.forEach((a, i) => {
    for (const m of a.models) if (usable(a.name, m) && named(m, model)) out.push([i, m.id]);
  });
  return out;
}
