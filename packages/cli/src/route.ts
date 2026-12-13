/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Which agent, model and effort a Run uses (crates/hmu/src/route.rs). In
// the worker, an agent of the machine's catalog that Jev chooses (the worker
// gives the chooser of its role); outside it, a Runner started by hand runs
// its own command, unrouted.

import type { Route as ProtoRoute, ReviewRouting } from "@hitmeup/proto";
import type { KeyAgent } from "./agent-key.ts";
import type { LimitKey } from "./limit-key.ts";
import type { Want } from "./runner-acp.ts";
import { current } from "./worker-scope.ts";

export const MODEL = "{model}";
export const EFFORT = "{effort}";

/** How a Run's agent was chosen, as the Run's record and pages show it. */
export type Route = ProtoRoute;

/** How the worker's log says an agent was started: "started with codex gpt-5 effort high (chosen by Jev, …)". */
export function startedWith(rt: Route): string {
  const how =
    rt.source === "jev" && rt.confidence !== undefined
      ? `chosen by Jev, confidence ${rt.confidence.toFixed(2)}`
      : "the first suitable agent's fallback model";
  const effort = rt.effort !== undefined ? ` effort ${rt.effort}` : "";
  return `started with ${rt.tool} ${rt.model}${effort} (${how})${rt.same_family_review ? " (same-family review)" : ""}`;
}

/** The command of one Run and how it was chosen. */
export interface Chosen {
  argv: string[];
  route?: Route;
  /** The chosen model and effort, for an agent that takes them in its session (ACP). */
  want?: Want;
  /** `argv` is an agent of the catalog: it speaks ACP whatever its name. */
  acp: boolean;
  /** The catalog agent `argv` starts, checked again just before it starts. */
  agent?: string;
  catalogRevision?: number;
  /** An agent by API key: switches it off in the ledger with a plain reason. */
  off?: (reason: string) => void;
  /** Where that agent's weekly limits are kept and which parser reads them. */
  limit?: LimitKey;
  /** Its place among the agents that run now, released when the Run ends. */
  release?: () => void;
  /** Just before the agent starts: its command is still the catalog's and allowed here (throws why not). */
  still?: (argv: string[]) => void;
  /** After the agent ran, however it ended: the weeks it reported, a Codex week read again. */
  after?: (argv: string[]) => Promise<void>;
  /** The agent runs on an API key: its key goes only into the agent's own process. */
  key?: KeyAgent;
}

/** What a chosen catalog agent brings to its Run's Job. */
export function chosenOptions(c: Chosen) {
  return {
    ...(c.want ? { want: c.want } : {}),
    ...(c.limit ? { limit: c.limit } : {}),
    ...(c.still ? { still: c.still } : {}),
    ...(c.after ? { after: c.after } : {}),
    ...(c.agent !== undefined ? { catalog: true } : {}),
    ...(c.off ? { off: c.off } : {}),
    ...(c.key ? { key: c.key } : {}),
  };
}

/** Why a Run gets no command: the line for the console, and the one its record keeps. */
export interface Refused {
  said: string;
  kept: string;
  /** An escalated build found no stronger agent: its Ticket goes to a person, not to wait. */
  stronger?: true;
  /** An eligible agent has no place for another parallel Run. */
  capacity?: true;
}

export class RefusedError extends Error {
  constructor(readonly refused: Refused) {
    super(refused.said);
  }
}

const refused = (why: string) => new RefusedError({ said: why, kept: why });

/** What a worker gives its roles: how they choose and whether they may take work now. */
export interface Router {
  choose(h: unknown, now: number): Promise<Chosen>;
  blocked(now: number): Promise<string | undefined>;
  /** Builder families (lower-cased) whose reviews wait for a weekly limit, each with what it waits for. */
  reviewRouting?(now: number): ReviewRouting | undefined;
  held?(now: number): Record<string, string>;
}

/** The families whose Tickets this role's claim leaves, until a limit resets or changes; outside the worker, none. */
export function heldFamilies(now: number): Record<string, string> {
  return current()?.router?.held?.(now) ?? {};
}

export function currentReviewRouting(now: number): ReviewRouting | undefined {
  return current()?.router?.reviewRouting?.(now);
}

/** Why this role may not take work now; outside the worker, nothing. */
export async function blocked(now: number): Promise<string | undefined> {
  return current()?.router?.blocked(now);
}

/**
 * The command and the route of a Run of hand-off `h`; throws a RefusedError.
 * Outside a worker, `standalone` (a lead Run's chooser on the machine's
 * catalog) chooses when given.
 */
export async function choose(
  argv: string[],
  h: unknown,
  now: number,
  standalone?: Router,
): Promise<Chosen> {
  const slot = current();
  if (slot === undefined && standalone !== undefined) return standalone.choose(h, now);
  if (slot === undefined) {
    if (argv.some((a) => a.includes(MODEL) || a.includes(EFFORT))) {
      throw refused(
        `the command has ${MODEL} or ${EFFORT}, but models are chosen only among the agents of a machine's catalog`,
      );
    }
    return { argv: [...argv], acp: false };
  }
  if (slot.router === undefined) {
    throw refused(
      "this machine has no agent catalog yet, and its Runs start only agents of it: add one in Settings → Agents, or let the next pass of `hmu worker run` bring the recipes' providers into it",
    );
  }
  return slot.router.choose(h, now);
}
