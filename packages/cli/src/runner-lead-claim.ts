/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The claim of a lead Run by the Coordinator's Runner (no Rust counterpart):
// the same key discipline as a shape claim (`lead-claim.json` is kept until a
// Run was kept for it). The server takes it only from a runner of the
// coordinator role; a refusal of the role (`scope.forbidden`) is no failure
// of the Runner: it takes nothing and goes on to shape Requests.

import { work } from "@hitmeup/client";
import { agentApi } from "./agent.ts";
import { line } from "./msgfmt.ts";
import type { Pass, Runner } from "./runner.ts";
import { leadRouter, STANDALONE } from "./runner-lead-route.ts";
import { notForMe } from "./runner-plan-claim.ts";
import { runGone } from "./runner-settle.ts";
import * as kept from "./runner-state.ts";

export { STANDALONE };

/** The repository bindings with the profiles this machine's owner allowed, as a claim sends them. */
export function allowedOf(r: Pick<Runner, "cfg">) {
  return Object.entries(r.cfg.profiles).flatMap(([name, p]) =>
    Object.entries(r.cfg.repos).map(([repo, b]) => ({
      repo,
      url: b.url,
      base: b.base,
      profile: name,
      rev: p.rev,
      sha256: p.sha256,
    })),
  );
}

/**
 * Try to take a lead Run: the Run's pass when one was taken, undefined when
 * there is none for this Runner (nothing waits for the lead, or the server
 * refused it as not for this agent). With `replayOnly` only a claim already
 * made is asked again (a drain or a recovery takes no new work).
 */
export async function leadPass(
  r: Runner,
  replayOnly: boolean,
  replay: boolean,
): Promise<Pass | undefined> {
  if (replayOnly && !replay) return undefined;
  // The lead's model is chosen among the agents of the machine's catalog (the
  // setting lead_model, else the strongest), in a worker or by a Runner started
  // by hand; without a catalog the Runner's own command could honour neither.
  if (leadRouter(r.env) === undefined) {
    if (r.leadWhy !== STANDALONE) r.say(`no lead Run taken: ${STANDALONE}`);
    r.leadWhy = STANDALONE;
    return undefined;
  }
  const body = kept.leadAsking(r.state, (key) => {
    const b: Record<string, unknown> = { key, machine: r.env.hostname, allowed: allowedOf(r) };
    if (r.cfg.provider !== undefined) b.provider = r.cfg.provider;
    return b;
  });
  // A drain that came meanwhile sends no claim, not even a replay.
  if (r.stop.claimsNothing) return "quit";
  const asked = performance.now();
  let h: Record<string, unknown>;
  try {
    const p = r.own.key.project_id;
    h = (await work.leadClaim(r.own.client, p, body, replayOnly)) as Record<string, unknown>;
  } catch (e) {
    const refused = notForMe(e);
    if (refused !== undefined || runGone(e)) {
      kept.nextLeadClaim(r.state);
      if (refused !== undefined && refused !== r.leadWhy)
        r.say(`no lead Run taken: ${line(refused, 200)}`);
      r.leadWhy = refused;
      return undefined;
    }
    throw agentApi(e);
  }
  r.leadWhy = undefined;
  if ((h.run ?? null) === null) {
    kept.nextLeadClaim(r.state);
    return undefined;
  }
  return r.take(h, asked, () => kept.nextLeadClaim(r.state));
}
