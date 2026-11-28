/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Chats (hitmeup-server messaging/chat.rs): a group, the built-in `#all`,
// or a DM thread, who is in their audience, and the single read ACL every
// route uses.
// - The audience of a group is its active admin, member and reader members.
//   A sponsor has no seat: no deliveries, no reading, no posting.
// - Readers read but don't post.
// - `#all` is virtual: every active principal; its id is the project id.
// - A project auditor reads every chat, but gets no deliveries and no
//   posting right from it.
// - A delivery is frozen history, never a read grant.

import { ApiError, looksLikeId, type PrincipalAddress, parseChat } from "@hitmeup/proto";
import { a2aRemote } from "@hitmeup/store/src/project/a2a-remotes.ts";
import { seatOf } from "@hitmeup/store/src/project/chat-list.ts";
import { group, groupByName, groupMembers } from "@hitmeup/store/src/project/groups.ts";
import {
  dmParticipants,
  dmThread,
  findDmThread,
  message,
} from "@hitmeup/store/src/project/message-reads.ts";
import type { Message } from "@hitmeup/store/src/project/message-types.ts";
import {
  listPrincipals,
  type Principal,
  principal,
  principalByName,
} from "@hitmeup/store/src/project/principals.ts";
import type { InProject } from "../projects.ts";
import { ownerLetsRead } from "./rights.ts";
import { allows } from "./scope.ts";

/** Name of the built-in group every member belongs to (`#all`, `#*`). */
export const ALL = "all";

/** A resolved chat and its current audience. */
export interface Chat {
  kind: "group" | "dm";
  /** Group id (the project id for `#all`) or DM thread id. */
  id: string;
  /** Display name: the group name, `all`, or `dm`. */
  name: string;
  builtin: boolean;
  /** The audience: members with a seat (group) or participants (DM). */
  members: Principal[];
  /** The caller's role in it (`member` in `#all` and DMs); null when not in it. */
  my_role: string | null;
}

/** Whether the caller may post here. */
export const canPost = (c: Chat) => c.my_role === "admin" || c.my_role === "member";

const notFound = (what: string) => ApiError.addressNotFound(what);

function checkProject(ip: InProject, project: string | null, what: string): void {
  if (project !== null && project.toLowerCase() !== ip.project.name.toLowerCase())
    throw notFound(what);
}

const allChat = (ip: InProject, audience: boolean): Chat => ({
  kind: "group",
  id: ip.project.id,
  name: ALL,
  builtin: true,
  members: audience ? listPrincipals(ip.db) : [],
  my_role: "member",
});

/**
 * A group chat: `#name` by name; a bare key by id when id-shaped, else by
 * name. `#all`, `#*`, `all`, `*` and the project id are the built-in group.
 * With its audience (`members`), for sending; without it for reading paths
 * (the read ACL looks the caller's seat up itself).
 */
export function groupChat(ip: InProject, raw: string, audience = true): Chat {
  const byName = raw.startsWith("#");
  const key = byName ? raw.slice(1) : raw;
  if (
    key === ALL ||
    key === "*" ||
    (!byName && key.toUpperCase() === ip.project.id.toUpperCase())
  ) {
    return allChat(ip, audience);
  }
  const g = byName ? groupByName(ip.db, key) : group(ip.db, key);
  if (g === null || g.archived_at !== null) throw notFound(`#${key}`);
  if (!audience) {
    const seat = seatOf(ip.db, g.id, ip.me.id);
    return {
      kind: "group",
      id: g.id,
      name: g.name,
      builtin: false,
      members: [],
      my_role: seat?.role ?? null,
    };
  }
  const members: Principal[] = [];
  let myRole: string | null = null;
  for (const m of groupMembers(ip.db, g.id)) {
    if (m.principal_id === ip.me.id) myRole = m.role;
    if (m.role === "sponsor") continue;
    const p = principal(ip.db, m.principal_id);
    if (p !== null && p.removed_at === null) members.push(p);
  }
  return { kind: "group", id: g.id, name: g.name, builtin: false, members, my_role: myRole };
}

/** A DM thread by id. */
export function dmChat(ip: InProject, id: string): Chat {
  const ids = dmParticipants(ip.db, id);
  if (ids === null) throw notFound(id);
  const members = ids.flatMap((pid) => {
    const p = principal(ip.db, pid);
    return p !== null && p.removed_at === null ? [p] : [];
  });
  return {
    kind: "dm",
    id,
    name: "dm",
    builtin: false,
    members,
    my_role: ids.includes(ip.me.id) ? "member" : null,
  };
}

/** The participants of `dm:@a,@b` (`spec`, parsed as `list`) with the caller, sorted. */
function dmIds(ip: InProject, spec: string, list: readonly PrincipalAddress[]): string[] {
  const ids = [ip.me.id];
  for (const a of list) {
    checkProject(ip, a.project, spec);
    // Never silently widened to every session of the agent.
    if (a.session !== null) {
      throw new ApiError(
        "feature.unavailable",
        `Addressing one session (@${a.name}:${a.session}) isn't available yet.`,
      ).withHint("Send to the agent: one of its live sessions takes the item.");
    }
    const p = principalByName(ip.db, a.name);
    if (p !== null) ids.push(p.id);
    else {
      // A live remote A2A agent is DMed by its registered name (and only here).
      const r = a2aRemote(ip.db, a.name);
      if (r === null || r.revoked_at !== null) throw notFound(`@${a.name}`);
      ids.push(r.id);
    }
  }
  const out = [...new Set(ids)].sort();
  if (out.length < 2)
    throw ApiError.addressSyntax(
      `${spec} has no one but you.`,
      "Name at least one other member: dm:@name.",
    );
  return out;
}

/** Resolve a chat spec as written by a sender: `#ops`, `#*`, `dm:@a,@b` (the DM thread is created if new). */
export function resolveForSend(ip: InProject, spec: string, now: number): Chat {
  // An existing DM thread by its id (what a reply knows); only its participants find it.
  if (looksLikeId(spec)) {
    const id = spec.toUpperCase();
    const ids = dmParticipants(ip.db, id);
    if (ids !== null && ids.includes(ip.me.id)) return dmChat(ip, id);
    throw notFound(spec);
  }
  const a = parseChat(spec);
  if (a.kind === "group") {
    checkProject(ip, a.project, spec);
    return groupChat(ip, `#${a.name}`);
  }
  if (a.kind !== "dm") throw notFound(spec);
  return dmChat(ip, dmThread(ip.db, dmIds(ip, spec, a.members), now));
}

/** A chat for reading: `#name`, a group name or id, `all`, a DM id, or an existing `dm:@a,@b` (reading never starts one). */
export function resolveForRead(ip: InProject, key: string): Chat {
  if (key.startsWith("dm:")) {
    const a = parseChat(key);
    if (a.kind !== "dm") throw notFound(key);
    const id = findDmThread(ip.db, dmIds(ip, key, a.members));
    if (id === null) throw notFound(key);
    return dmChat(ip, id);
  }
  if (!key.startsWith("#") && dmParticipants(ip.db, key) !== null) return dmChat(ip, key);
  return groupChat(ip, key, false);
}

/** The one read ACL: may the caller read `chat` (and, when given, message `msg`)? */
export function canRead(ip: InProject, chat: Chat, msg: Message | null): boolean {
  const who = ip.me;
  if (who.removed_at !== null) return false;
  if (!allows(ip.scope, "read", chat) || !ownerLetsRead(ip, chat, msg)) return false;
  if (who.audit || chat.builtin) return true;
  if (chat.kind === "dm") return chat.members.some((p) => p.id === who.id);
  const seat = seatOf(ip.db, chat.id, who.id);
  if (seat === null || seat.role === "sponsor") return false;
  const fromJoin = group(ip.db, chat.id)?.history === "from_join";
  // The seq boundary orders a join against a message even within one millisecond.
  return fromJoin && msg !== null ? msg.seq > seat.joined_seq : true;
}

/** The chat of `kind` (`group` or `dm`) with id `id`, for reading paths. */
export const chatBy = (ip: InProject, kind: string, id: string) =>
  kind === "dm" ? dmChat(ip, id) : groupChat(ip, id, false);

/** The chat a stored message belongs to. */
export function chatOf(ip: InProject, m: Message): Chat {
  if (m.chat_kind === "dm") return dmChat(ip, m.chat_id);
  if (m.chat_id === ip.project.id) return allChat(ip, false);
  return groupChat(ip, m.chat_id, false);
}

/** The message `id` if the caller may read it, else `address.not_found` (as for one that doesn't exist). */
export function readableMessage(ip: InProject, id: string): [Message, Chat] {
  const m = message(ip.db, id);
  if (m === null) throw notFound(`message ${id}`);
  const chat = chatOf(ip, m);
  if (!canRead(ip, chat, m)) throw notFound(`message ${id}`);
  return [m, chat];
}

/** The parent `replyTo` names, readable by the caller IN `chat`; a hidden one is `address.not_found`. */
export function parentIn(ip: InProject, chat: Chat, replyTo: string | null): Message | null {
  if (replyTo === null) return null;
  const [m, c] = readableMessage(ip, replyTo);
  if (c.kind !== chat.kind || c.id !== chat.id) throw notFound(`message ${replyTo} in this chat`);
  return m;
}
