/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Intake joins (no Rust counterpart): a new Request joins an open group (in
// proposed, approved or working, with room under `group_max_issues`) when the
// Coordinator decided they fit, with a reason that is kept as the item reason.
// A join is checked here, for the grouper's answer and for the fallback alike:
// the reason is not empty, the group is known, takes Requests and has room.

import type { Database } from "bun:sqlite";
import { groups } from "@hitmeup/proto";
import { groupTx, type RequestGroup } from "./request-groups.ts";
import { consolidationOf } from "./request-groups-consolidation.ts";
import { addItemTx, joinableTx, maxSizeTx, touchTx } from "./request-groups-write.ts";

/** An open group the grouper may join a Request to. */
export interface OpenGroup {
  code: string;
  /** The title of the group's first Request. */
  title: string;
  state: groups.GroupState;
  reason: string;
  requests: { code: string; title: string }[];
}

/** The groups in proposed, approved or working that still have room, oldest first. */
export function openGroupsTx(c: Database): OpenGroup[] {
  const max = maxSizeTx(c);
  return c
    .query<{ code: string }, []>(
      "SELECT code FROM request_groups WHERE state IN ('proposed','approved','working') ORDER BY seq",
    )
    .all()
    .flatMap(({ code }) => {
      const g = groupTx(c, code) as RequestGroup;
      if (g.requests.length === 0 || g.requests.length >= max) return [];
      if (consolidationOf(c, g.id) !== null) return [];
      return [
        {
          code: g.code,
          title: g.requests[0]?.title ?? "",
          state: g.state,
          reason: g.reason,
          requests: g.requests.map((r) => ({ code: r.code, title: r.title })),
        },
      ];
    });
}

/** Why `n` more Requests with `reason` may not join group `key` now, in words; null when they may. */
export function joinProblem(c: Database, key: string, n: number, reason: string): string | null {
  if (reason.trim() === "") return `A join into ${key} needs a reason.`;
  const g = groupTx(c, key);
  if (g === null) return `There is no group ${key} to join.`;
  if (!groups.takesRequests(g.state))
    return `Group ${g.code} is in ${g.state}: it takes no new Requests.`;
  if (consolidationOf(c, g.id) !== null)
    return `Group ${g.code} has a group merge pending: it takes no new Requests.`;
  const max = maxSizeTx(c);
  if (g.requests.length + n > max)
    return `Group ${g.code} holds ${g.requests.length} Requests: ${n} more would pass the limit of ${max} (group_max_issues).`;
  return null;
}

/**
 * Put Requests `ids` into group `key` with `reason`, as `by`. The caller has
 * checked the join (`joinProblem`); the Requests must be in no group.
 */
export function joinTx(
  c: Database,
  key: string,
  ids: string[],
  reason: string,
  by: string,
  at: number,
): string {
  const g = groupTx(c, key) as RequestGroup;
  for (const id of ids) addItemTx(c, g.id, joinableTx(c, id), reason.trim(), by, at);
  touchTx(c, g.id, at);
  return g.id;
}
