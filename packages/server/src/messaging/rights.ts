/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What an agent or service may do in a chat, on top of its own seat
// (hitmeup-server messaging/rights.rs): effective = owner's current rights ∩
// agent capabilities ∩ agent seat ∩ token or session scope. In a group the
// agent's owner must be there too. This part holds the owner side; the
// chat-bound checks come with the messages routes.

import { agentOwner, capabilities } from "@hitmeup/store/src/project/agents.ts";
import { seatOf } from "@hitmeup/store/src/project/chat-list.ts";
import type { GroupMember } from "@hitmeup/store/src/project/groups.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { type Principal, principalByAccount } from "@hitmeup/store/src/project/principals.ts";

/** The live project principal of `agent`'s owner. */
export function ownerOf(db: ProjectDb, agent: Principal): Principal | null {
  const owner = agentOwner(db, agent.id);
  if (owner === null) return null;
  const p = principalByAccount(db, owner.owner_account_id);
  return p !== null && p.removed_at === null ? p : null;
}

/** The seat of `agent`'s owner in group `groupId` (any role, sponsor included). */
export function ownerSeat(db: ProjectDb, agent: Principal, groupId: string): GroupMember | null {
  const p = ownerOf(db, agent);
  return p === null ? null : seatOf(db, groupId, p.id);
}

/** The role of `agent`'s owner in group `groupId`. */
export const ownerRoleIn = (db: ProjectDb, agent: Principal, groupId: string) =>
  ownerSeat(db, agent, groupId)?.role ?? null;

/** Whether agent or service `p` has capability `cap`; people have all. */
export const hasCapability = (db: ProjectDb, p: Principal, cap: string) =>
  p.kind === "human" || capabilities(db, p.id).includes(cap);
