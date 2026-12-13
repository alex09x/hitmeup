/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The claim of a plan review by a reviewer's Runner (no Rust counterpart): the
// same key discipline as a shape claim (`plan-review-claim.json` is kept until
// a Run was kept for it). The server refuses a reviewer of the planner's own
// agent or model family (`work.rule`): that is no failure of the Runner. It
// takes nothing and goes on to the Tickets it may review.

import { ClientError, files } from "@hitmeup/client";
import { agentApi } from "./agent.ts";
import { line } from "./msgfmt.ts";
import { currentReviewRouting } from "./route.ts";
import type { Pass, Runner } from "./runner.ts";
import { runGone } from "./runner-settle.ts";
import * as kept from "./runner-state.ts";
import { laneBase } from "./worker-lanes.ts";

/** The server's refusals that mean "not for this reviewer, now": the planner's own family, or no reviewer role. */
const NOT_FOR_ME = new Set(["work.rule", "scope.forbidden"]);

/** The current reason is shared by the role's lanes and survives a worker retry. */
function sayPlanWait(r: Runner, why: string | undefined): void {
  const state = laneBase(r.state);
  const name = "plan-review-wait.json";
  let previous: unknown = r.planWhy;
  try {
    previous = files.loadJson(state, name);
    if (previous !== why) {
      if (why === undefined) files.remove(state, name);
      else files.save(state, name, JSON.stringify(why));
    }
  } catch {
    // The Runner can still log once in this process if its wait file is unavailable.
  }
  if (why !== undefined && why !== previous) r.say(`no plan review taken: ${line(why, 1000)}`);
  r.planWhy = why;
}

/** The server's word when it refused this claim as not for this reviewer. */
export function notForMe(e: unknown): string | undefined {
  if (!(e instanceof ClientError) || e.server === undefined) return undefined;
  return NOT_FOR_ME.has(e.server.code) ? e.server.message || e.server.code : undefined;
}

/**
 * Try to take a plan review: the Run's pass when one was taken, undefined when
 * there is none for this Runner (nothing waits, or the server refused it as
 * not for this reviewer). With `replayOnly` only a claim already made is asked
 * again (a drain or a recovery takes no new work).
 */
export async function planReviewPass(
  r: Runner,
  replayOnly: boolean,
  replay: boolean,
): Promise<Pass | undefined> {
  if (replayOnly && !replay) return undefined;
  const body = kept.planAsking(r.state, (key) => {
    const b: Record<string, unknown> = { key, machine: r.env.hostname };
    if (r.cfg.provider !== undefined) b.provider = r.cfg.provider;
    return b;
  });
  const path = `${r.project}/plan-reviews/claim${replayOnly ? "?replay_only=true" : ""}`;
  // A drain that came meanwhile sends no claim, not even a replay.
  if (r.stop.claimsNothing) return "quit";
  const asked = performance.now();
  let h: Record<string, unknown>;
  try {
    const review = replayOnly ? undefined : currentReviewRouting(r.env.now());
    const sent = review === undefined ? body : { ...body, review_routing: review };
    h = (await r.own.client.call("POST", path, { body: sent })) as Record<string, unknown>;
  } catch (e) {
    const refused = notForMe(e);
    if (refused !== undefined || runGone(e)) {
      kept.nextPlanClaim(r.state);
      if (!replayOnly) sayPlanWait(r, refused);
      return undefined;
    }
    throw agentApi(e);
  }
  if ((h.run ?? null) === null) {
    const why = typeof h.why === "string" ? h.why : undefined;
    if (!replayOnly) sayPlanWait(r, why);
    kept.nextPlanClaim(r.state);
    return undefined;
  }
  sayPlanWait(r, undefined);
  return r.take(h, asked, () => kept.nextPlanClaim(r.state));
}

/**
 * Try to take the lead round of a plan whose reviews reached the limit, as a
 * Coordinator: the Run's pass when one was taken, undefined when none waits or
 * the server refused it as not for this agent (no coordinator role). The same
 * key discipline as a plan review (`plan-lead-claim.json`).
 */
export async function planLeadPass(
  r: Runner,
  replayOnly: boolean,
  replay: boolean,
): Promise<Pass | undefined> {
  if (replayOnly && !replay) return undefined;
  const body = kept.planLeadAsking(r.state, (key) => {
    const b: Record<string, unknown> = { key, machine: r.env.hostname };
    if (r.cfg.provider !== undefined) b.provider = r.cfg.provider;
    return b;
  });
  const path = `${r.project}/plan-leads/claim${replayOnly ? "?replay_only=true" : ""}`;
  // A drain that came meanwhile sends no claim, not even a replay.
  if (r.stop.claimsNothing) return "quit";
  const asked = performance.now();
  let h: Record<string, unknown>;
  try {
    h = (await r.own.client.call("POST", path, { body })) as Record<string, unknown>;
  } catch (e) {
    // A server that predates the plan lead rounds has none to give.
    const old = e instanceof ClientError && e.server?.code === "not_found";
    const refused = notForMe(e);
    if (refused !== undefined || runGone(e) || old) {
      kept.nextPlanLeadClaim(r.state);
      if (refused !== undefined && refused !== r.planLeadWhy)
        r.say(`no plan lead round taken: ${line(refused, 200)}`);
      r.planLeadWhy = refused;
      return undefined;
    }
    throw agentApi(e);
  }
  r.planLeadWhy = undefined;
  if ((h.run ?? null) === null) {
    kept.nextPlanLeadClaim(r.state);
    return undefined;
  }
  return r.take(h, asked, () => kept.nextPlanLeadClaim(r.state));
}
