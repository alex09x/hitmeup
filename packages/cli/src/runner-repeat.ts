/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Run whose agent by API key was switched off by the API's word (an
// exhausted credit, a refused key) is not ended: its kept record is marked to
// begin again (runner-restart.ts), with the same claim and end key. No failed
// attempt is sent, so the Ticket does not count one, and the next choice
// leaves the closed agent out (the ledger's off record).

import { pinRun, rememberNotOffered } from "./route-gone.ts";
import type { Runner } from "./runner.ts";
import * as kept from "./runner-state.ts";
import { storedRevision } from "./worker-catalog.ts";

/**
 * Mark `k` to begin again after agent `tool` offered no model `model`: no failure is
 * counted, the model is not chosen again in this process, and the next choice takes
 * another model. When none is left the choice ends the Run as "Waiting for an agent".
 */
export function repeatNotOffered(
  r: Runner,
  k: kept.Kept,
  tool: string,
  model: string,
  said: string,
  revision?: number,
): "ran" {
  const current = storedRevision(r.env.configDir);
  if (current !== null && (current === undefined || revision === undefined || current === revision))
    rememberNotOffered(tool, model);
  const refused = k.modelRetry?.agent === tool ? k.modelRetry.refused : [];
  k.modelRetry = { agent: tool, refused: [...new Set([...refused, model])] };
  pinRun(kept.keptId(k), tool);
  r.say(
    `run ${kept.keptId(k)} of ${kept.keptName(k)}: ${said}; the Run is made again with another model`,
  );
  kept.markRestart(r.state, k);
  return "ran";
}

/** Mark `k` to begin again after its agent was switched off for `reason`; the pass that ran it ends. */
export function repeatOff(r: Runner, k: kept.Kept, reason: string): "ran" {
  r.say(
    `run ${kept.keptId(k)} of ${kept.keptName(k)}: the agent was switched off (${reason}); the Run is made again on another agent`,
  );
  kept.markRestart(r.state, k);
  return "ran";
}
