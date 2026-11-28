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
// agent's owner must be there too: any role lets the agent read (bounded by
// the owner's own join in a `from_join` group); admin, member or sponsor lets
// it post. Capabilities: `post`, `dm`, `broadcast` (`#all`), `urgent`.

import { ApiError } from "@hitmeup/proto";
import { agentOwner, capabilities } from "@hitmeup/store/src/project/agents.ts";
import { seatOf } from "@hitmeup/store/src/project/chat-list.ts";
import { type GroupMember, group } from "@hitmeup/store/src/project/groups.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import type { Message } from "@hitmeup/store/src/project/message-types.ts";
import { type Principal, principalByAccount } from "@hitmeup/store/src/project/principals.ts";
import { type InProject, isAdmin } from "../projects.ts";
import { type Chat, canPost } from "./chat.ts";
import { allows } from "./scope.ts";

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

const fromJoin = (db: ProjectDb, id: string) => group(db, id)?.history === "from_join";

/**
 * The `seq` after which the caller may read messages of `chat`, once it may
 * read the chat: a `from_join` group starts after the caller's seat (unless
 * an auditor) and, for an agent, after its owner's.
 */
export function readFloor(ip: InProject, chat: Chat): number {
  if (chat.kind !== "group" || chat.builtin || !fromJoin(ip.db, chat.id)) return 0;
  let floor = 0;
  if (!ip.me.audit) floor = seatOf(ip.db, chat.id, ip.me.id)?.joined_seq ?? 0;
  if (ip.me.kind !== "human") {
    const s = ownerSeat(ip.db, ip.me, chat.id);
    if (s !== null) floor = Math.max(floor, s.joined_seq);
  }
  return floor;
}

/**
 * Whether the caller moderates `chat` (deletes others' messages, uses the
 * admins' pin rule): a project admin or an admin of the group. An agent or
 * service holds it only while its owner holds it too.
 */
export function moderates(ip: InProject, chat: Chat): boolean {
  const groupAdmin = (role: string | null) =>
    chat.kind === "group" && !chat.builtin && role === "admin";
  const mine = isAdmin(ip.me) || groupAdmin(chat.my_role);
  if (!mine || ip.me.kind === "human") return mine;
  const owner = ownerOf(ip.db, ip.me);
  if (owner === null) return false;
  if (isAdmin(owner)) return true;
  const ownerRole =
    chat.kind === "group" && !chat.builtin ? ownerRoleIn(ip.db, ip.me, chat.id) : null;
  return groupAdmin(ownerRole);
}

/** Whether a scope allows `verb` in `chat`. */
export const scopeAllows = (scope: readonly string[] | null, verb: string, chat: Chat) =>
  allows(scope, verb, chat);

/** Whether the owner side lets the caller (an agent) read `chat`, and message `msg` in it. */
export function ownerLetsRead(ip: InProject, chat: Chat, msg: Message | null): boolean {
  if (ip.me.kind === "human" || chat.kind === "dm" || chat.builtin) return true;
  const seat = ownerSeat(ip.db, ip.me, chat.id);
  if (seat === null) return false;
  return fromJoin(ip.db, chat.id) && msg !== null ? msg.seq > seat.joined_seq : true;
}

const lacks = (cap: string, what: string) =>
  ApiError.scopeForbidden().withHint(
    `This agent has no \`${cap}\` capability (${what}); a project owner or admin can grant it.`,
  );

/** May the caller post in `chat`? Throws the refusal to send. */
export function checkPost(ip: InProject, chat: Chat): void {
  if (!canPost(chat)) throw ApiError.scopeForbidden().withHint("Readers can't post in this group.");
  let cap: string;
  let what: string;
  if (chat.kind === "dm") [cap, what] = ["dm", "direct messages"];
  else if (chat.builtin) [cap, what] = ["broadcast", "posting to #all"];
  else [cap, what] = ["post", "posting to groups"];
  if (!hasCapability(ip.db, ip.me, cap)) throw lacks(cap, what);
  if (!scopeAllows(ip.scope, "post", chat)) {
    const target = chat.kind === "dm" ? "dm" : `#${chat.name}`;
    throw ApiError.scopeForbidden().withHint(`This token's scope has no post:${target}.`);
  }
  if (ip.me.kind !== "human" && chat.kind === "group" && !chat.builtin) {
    const role = ownerRoleIn(ip.db, ip.me, chat.id);
    if (role !== "admin" && role !== "member" && role !== "sponsor") {
      throw new ApiError(
        "scope.owner_lacks_rights",
        "This agent's owner can't post in this group.",
      ).withHint("The owner must be a member of the group, or its sponsor; ask a group admin.");
    }
  }
}

/** May the caller send with `priority`? Agents need `urgent` for urgent. */
export function checkPriority(ip: InProject, priority: string | null): void {
  if (priority === "urgent" && !hasCapability(ip.db, ip.me, "urgent"))
    throw lacks("urgent", "urgent messages");
}
