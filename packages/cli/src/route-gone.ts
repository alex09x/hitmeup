/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Which catalog models a Run may be given: on, not marked gone (also when an
// older server sends a gone model as enabled), and not one this process saw
// its agent refuse as not offered.

import type { Agent } from "@hitmeup/proto";

type Model = Agent["models"][number];

/** `agent/model` of every model an agent refused as not offered, in this process. */
const refused = new Set<string>();

/** The start of the agent's answer for a model it does not offer (runner-acp.ts). */
export const NOT_OFFERED = "the agent offers no model ";

/** Remember that agent `agent` does not offer model `model`: it is not chosen again in this process. */
export function rememberNotOffered(agent: string, model: string): void {
  refused.add(`${agent}/${model}`);
}

/** Run id → the agent that refused a model of that Run: its next choice stays with that agent. */
const pinned = new Map<string, string>();

export function releasePin(run: string): void {
  pinned.delete(run);
}

/** A replacement command or changed advertised models invalidates old refusals. */
export function changedAgents(before: Agent[], after: Agent[]): void {
  for (const old of before) {
    const now = after.find((a) => a.name === old.name);
    if (
      now &&
      JSON.stringify([old.command, old.models]) === JSON.stringify([now.command, now.models])
    )
      continue;
    for (const key of refused) if (key.startsWith(old.name + "/")) refused.delete(key);
  }
}

/** Pin Run `run` to agent `agent` for its next choice. */
export function pinRun(run: string, agent: string): void {
  if (run !== "") pinned.set(run, agent);
}

/** The agent Run `run` is pinned to, if any. */
export const pinnedAgent = (run: unknown): string | undefined =>
  typeof run === "string" ? pinned.get(run) : undefined;

/** Forget every remembered model (tests). */
export function forgetNotOffered(): void {
  refused.clear();
  pinned.clear();
}

/** Whether model `m` of agent `agent` may be given to a Run. */
export const usable = (agent: string, m: Model): boolean =>
  m.enabled && m.gone !== true && !refused.has(`${agent}/${m.id}`);
