/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How a machine chose the model of one Run, as it reports it
// (crates/hitmeup-proto/src/route.rs). Display text for people; the server
// checks only its bounds.

import { z } from "zod";
import { Effort } from "./agent.ts";
import { PROVIDER_ERROR, providerLabel } from "./provider.ts";
import { label } from "./worker.ts";

/** Who decided the model: Jev among the owner's models, or the recipe's own. */
export const RouteSource = z.enum(["jev", "default"]);

/**
 * Starts the failure text of a Run that no agent could take. The Ticket then
 * waits with that reason on the board; such a Run does not count among the
 * failures that stop a Ticket.
 */
export const REFUSED = "Waiting for an agent: ";

/** The failure text of a Run refused for `why`. */
export const refused = (why: string) => `${REFUSED}${why}`;

/** The reason a refused Run gives for waiting, if `why` is such a failure. */
export const refusal = (why: string) =>
  why.startsWith(REFUSED) ? why.slice(REFUSED.length).trim() : undefined;

/**
 * Starts the failure text of a Run that cannot succeed again as it is (its
 * earlier result cannot be fetched). One such failure puts the Ticket to
 * waiting for the lead at once, with the text as the note.
 */
export const LEAD_NOW = "Waits for the lead: ";

/** The failure text of a Run that sends its Ticket to the lead at once, for `why`. */
export const leadNow = (why: string) => `${LEAD_NOW}${why}`;

/** The reason, if `why` is the failure text of such a Run. */
export const leadReason = (why: string) =>
  why.startsWith(LEAD_NOW) ? why.slice(LEAD_NOW.length).trim() : undefined;

/**
 * Starts the failure text of an escalated build (a stronger agent was asked
 * for) that found no stronger agent on the machine. The Ticket then goes to a
 * person with that reason, at once.
 */
export const NO_STRONGER = "No stronger agent: ";

/** The failure text of an escalated build that found no stronger agent, for `why`. */
export const noStronger = (why: string) => `${NO_STRONGER}${why}`;

/** The reason no stronger agent was found, if `why` is such a failure. */
export const strongerLack = (why: string) =>
  why.startsWith(NO_STRONGER) ? why.slice(NO_STRONGER.length).trim() : undefined;

/** The only effort levels, for every tool. */
export const EFFORTS = Effort.options;

/** The weekly share of a provider account left when the Run began. */
export const Quota = z.strictObject({
  /** 0..1. */
  weekly_left: z.number(),
  /** Unix seconds, when the provider said. */
  resets_at: z.number().int().optional(),
});

/** Jev's next choice, and how likely it found it. */
export const Second = z.strictObject({ model: z.string(), probability: z.number() });

export const RouteShape = z.strictObject({
  tool: z.string(),
  /** The family of the catalog agent that ran: a review avoids the builder's. */
  family: z.string().optional(),
  /** The model's full identifier. */
  model: z.string(),
  effort: z.string().optional(),
  source: RouteSource,
  /** Jev's confidence in its model choice, 0..1. */
  confidence: z.number().optional(),
  second: Second.optional(),
  /** Why the default was used, or a note on the choice. */
  why: z.string().optional(),
  /** The host the work text was sent to for the choice. */
  sent_to: z.string().optional(),
  quota: Quota.optional(),
  same_family_review: z.literal(true).optional(),
});
export type Route = z.infer<typeof RouteShape>;

const unit = (v: number | undefined) => v === undefined || (v >= 0 && v <= 1);
const HOST = /^[A-Za-z0-9.\-:[\]]{1,253}$/;

/** The first bound `r` breaks, in the Rust words; undefined if none. */
export function routeError(r: Route): string | undefined {
  if (!providerLabel(r.tool) || !providerLabel(r.model)) return PROVIDER_ERROR;
  if (r.family !== undefined && !label(r.family)) return "The family is a short label.";
  if (r.effort !== undefined && !(EFFORTS as readonly string[]).includes(r.effort)) {
    return "The effort is low, medium or high.";
  }
  if (r.second !== undefined && !label(r.second.model)) return "The second model is a short label.";
  if (!unit(r.confidence) || !unit(r.second?.probability) || !unit(r.quota?.weekly_left)) {
    return "Confidence, probability and the weekly share are between 0 and 1.";
  }
  if (r.sent_to !== undefined && !HOST.test(r.sent_to)) return "sent_to is a host name.";
  const why = r.why;
  if (why !== undefined && (why.trim() === "" || [...why].length > 200 || /\p{Cc}/u.test(why))) {
    return "The reason is one line of at most 200 characters.";
  }
  return undefined;
}

export const Route = RouteShape.superRefine((r, ctx) => {
  const e = routeError(r);
  if (e) ctx.addIssue({ code: "custom", message: e });
});

/** One sentence for people: what ran and who chose it. */
export function routeSummary(r: Route): string {
  const effort = r.effort === undefined ? "" : `, effort ${r.effort}`;
  let who = "recipe default";
  if (r.source !== "default") {
    who =
      r.confidence === undefined
        ? "chosen by Jev"
        : `chosen by Jev (confidence ${r.confidence.toFixed(2)})`;
  }
  return `${r.tool} ${r.model}${effort}, ${who}${r.same_family_review ? " (same-family review)" : ""}`;
}
