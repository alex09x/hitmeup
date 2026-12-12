/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The providers' weeks read by the worker itself, beside the lanes, never
// holding up a pass: the Codex week every five minutes whenever some agent
// goes to Codex, and the Claude week every five minutes only while the stored
// week is known and held under the choice's threshold (a week at or over it
// comes from Runs, and a week whose reset has passed is unknown). Each has its
// own busy key and timestamp, so neither delays the other.

import { FLOOR } from "./route-config.ts";
import { held, providers, reread, rereadClaude } from "./route-limits.ts";
import { overall } from "./route-limits-roles.ts";
import { stored } from "./route-quota.ts";
import { active, type Cached } from "./worker-catalog.ts";
import type { Lanes } from "./worker-lane-set.ts";
import { type Adapter, adapters as acpAdapters } from "./worker-limits-acp.ts";
import { programs as claudeOrder } from "./worker-limits-claude.ts";
import { programs as codexOrder } from "./worker-limits-codex.ts";
import type { Policy } from "./worker-policy.ts";

export const LIMITS_EVERY_MS = 300_000;

/** The lanes of the quota reads: the Codex week and the Claude week. */
export const READ_LANES = ["limits\0", "limits-claude\0"] as const;
const [CODEX_LANE, CLAUDE_LANE] = READ_LANES;

const due = (read: number | undefined, now: number) =>
  read === undefined || now - read >= LIMITS_EVERY_MS;

/** Whether the stored Claude week is known and under the choice's threshold. */
export function claudeHeld(config: string, c: Cached | undefined, p: Policy, now: number): boolean {
  const left = stored(config, "claude", now)?.weekly_left;
  if (left === undefined) return false;
  const live = c !== undefined && active(c) ? c : undefined;
  const threshold =
    live === undefined ? FLOOR : overall(config, live, p.trust, "claude", left).threshold;
  return held(left, threshold);
}

/** Start the reads that are due as lanes of their own. */
export function pollLimits(
  config: string,
  v: (k: string) => string | undefined,
  catalog: Cached | undefined,
  p: Policy,
  lanes: Lanes,
  now: number = Date.now(),
  log: (line: string) => void = () => {},
  acp: Adapter[] = acpAdapters(catalog, p),
): void {
  const tools = providers(catalog, p);
  if (tools.includes("codex") && !lanes.busy.has(CODEX_LANE) && due(lanes.limitsRead, now)) {
    lanes.limitsRead = now;
    // The `codex` an approved agent or a recipe runs first, then the PATH's,
    // then the routing file's (worker-limits-codex.ts). A quiet worker or one
    // with a long Run still gets here: the wait between passes is at most 15 s.
    const programs = codexOrder(config, v, catalog, p);
    lanes.spawn(CODEX_LANE, undefined, async () => {
      await reread(config, v, programs, acp, log);
    });
  }
  if (
    tools.includes("claude") &&
    !lanes.busy.has(CLAUDE_LANE) &&
    due(lanes.claudeRead, now) &&
    claudeHeld(config, catalog, p, now)
  ) {
    lanes.claudeRead = now;
    const programs = claudeOrder(catalog, p);
    lanes.spawn(CLAUDE_LANE, undefined, async () => {
      await rereadClaude(config, v, programs, acp, log);
    });
  }
}
