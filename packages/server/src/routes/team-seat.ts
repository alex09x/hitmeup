/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Team listing's owner-seat mark: a seat of an agent whose owner has no
// seat that lets it act in a group of the project's work is marked with the
// reason (computed by the store) and whether the caller may give the seat.

import { group } from "@hitmeup/store/src/project/groups.ts";
import { ownerSeatReasonOf } from "@hitmeup/store/src/project/owner-seat.ts";
import type { InProject } from "../projects.ts";
import { canManage } from "./groups.ts";
import { visible } from "./work-board.ts";

type Json = Record<string, unknown>;

/** The groups the project's work happens in, as the caller sees them. */
export function workGroups(ip: InProject): string[] {
  return [...new Set(visible(ip).map(([r]) => r.chat_id))];
}

/** Say on a Ticket view's `queue_blocker` whether the caller may give the seat. */
export function markBlocker(ip: InProject, view: Json): void {
  const b = view.queue_blocker as (Json & { group_id: string; fix: string }) | null | undefined;
  if (b === null || b === undefined) return;
  const g = group(ip.db, b.group_id);
  view.queue_blocker = { ...b, can_give: g !== null && b.fix === "give_seat" && canManage(ip, g) };
}

/** Mark `seat` of `agentId` with its owner-seat reasons in `groups`, if there are any. */
export function markOwnerSeat(ip: InProject, seat: Json, agentId: string, groups: string[]): void {
  const marks: Json[] = [];
  for (const id of groups) {
    const reason = ownerSeatReasonOf(ip.db, agentId, id);
    if (reason === null) continue;
    const g = group(ip.db, id);
    // Only an owner who is a project member can be given the seat; the caller must manage the group.
    const can = g !== null && reason.fix === "give_seat" && canManage(ip, g);
    marks.push({ ...reason, can_give: can });
  }
  if (marks.length > 0) seat.owner_seat = marks;
}
