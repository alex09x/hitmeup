/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Who is woken (hitmeup-server messaging/wake.rs, wake/policy.rs and
// fan_reply.rs). The audience is always the chat; mentions, `notify`,
// replies, DMs and announcements only pick who among it gets a `wake`
// delivery. Everyone else in the audience gets a `passive` one.

import { ApiError, parseAddress, parseMentions } from "@hitmeup/proto";
import { agentOwner, wakeFrom } from "@hitmeup/store/src/project/agents.ts";
import { directoryRev } from "@hitmeup/store/src/project/group-directory.ts";
import { groupByName, groupMembers } from "@hitmeup/store/src/project/groups.ts";
import { now as dbNow } from "@hitmeup/store/src/project/index.ts";
import type { Mention, Recipient } from "@hitmeup/store/src/project/message-types.ts";
import {
  type Principal,
  principalByAccount,
  principalByName,
} from "@hitmeup/store/src/project/principals.ts";
import { shownNameOf } from "@hitmeup/store/src/project/remote-names.ts";
import { type RemoteMember, remoteAudience } from "@hitmeup/store/src/project/seat-reads.ts";
import { type InProject, isAdmin } from "../projects.ts";
import { ALL, type Chat, groupChat } from "./chat.ts";
import { hasCapability, ownerRoleIn, ownerSeat } from "./rights.ts";

/** The computed fan-out of one message. */
export interface FanOut {
  /** Mentions with their frozen resolution. */
  mentions: Mention[];
  /** One per audience member except the sender. */
  recipients: Recipient[];
  /** Remote members seated in a shared group (or the other side of a DM across a link). */
  remote: Recipient[];
  /** A shared group's directory revision this was resolved against. */
  directory: string | null;
}

/** Sender facts carried by a verified linked-DM submission. */
export interface LinkedDmWake {
  human: boolean | null;
  addressed: boolean;
}

/** What the sender asked for, besides the body. */
export interface WakeAsk {
  /** `notify` selector inside the chat (`#ops:agents`, `#ops[role=x]`). */
  notify: string | null;
  /** `wake: "all"`. */
  all: boolean;
  /**
   * Sender of the replied-to message: a reply wakes it when a person is on
   * either side; an agent's reply to an agent only by naming it.
   */
  reply_to_sender: string | null;
  linked_dm: LinkedDmWake | null;
}

/**
 * The loop-guard depth of a new message. Humans start (or restart) the causal
 * chain at 0; only a message sent by an agent or service grows its parent's depth.
 */
export const nextHops = (senderKind: string, parentHops: number | null) =>
  senderKind === "human" || parentHops === null ? 0 : parentHops + 1;

/**
 * Whether the sender may wake `recipient` under the recipient's wake policy
 * (`wake_from`). No policy, or a human recipient: anyone may. Rules: `owner`,
 * `project`, `@name`, `#group` (an active member of that group).
 */
export function mayWake(ip: InProject, recipient: Principal): boolean {
  if (recipient.kind === "human") return true;
  const rules = wakeFrom(ip.db, recipient.id);
  if (rules.length === 0) return true;
  const me = ip.me;
  return rules.some((rule) => {
    if (rule === "project") return true;
    if (rule === "owner")
      return (
        me.account_id !== null &&
        agentOwner(ip.db, recipient.id)?.owner_account_id === me.account_id
      );
    if (rule.startsWith("@")) return me.name.toLowerCase() === rule.slice(1).toLowerCase();
    if (rule.startsWith("#")) {
      // The sender's EFFECTIVE place in the group: an agent whose owner lost the group's rights isn't eligible.
      const g = groupByName(ip.db, rule.slice(1));
      if (g === null) return false;
      const seated = groupMembers(ip.db, g.id).some(
        (m) => m.principal_id === me.id && m.role !== "sponsor",
      );
      return seated && (me.kind === "human" || ownerSeat(ip.db, me, g.id) !== null);
    }
    return false;
  });
}

/** The member filter of a `notify` selector: the same group chat, narrowed by kind and role. */
function notifyFilter(ip: InProject, chat: Chat, sel: string): (p: Principal) => boolean {
  const bad = (why: string) =>
    ApiError.addressSyntax(
      `notify ${JSON.stringify(sel)}: ${why}`,
      "Use the chat itself, e.g. #ops:agents or #ops[role=developer].",
    );
  const g = parseAddress(sel);
  if (g.kind !== "group") throw bad("must be a group selector");
  if (chat.kind !== "group") throw bad("DMs wake every participant already");
  const same = g.name.toLowerCase() === chat.name.toLowerCase() || (chat.builtin && g.name === ALL);
  const projectOk = g.project === null || g.project.toLowerCase() === ip.project.name.toLowerCase();
  if (!same || !projectOk) throw bad("must select inside the same chat");
  return (p) => {
    // Services (CI, API agents) are agents for addressing.
    let kindOk = true;
    if (g.kindFilter === "agents") kindOk = p.kind === "agent" || p.kind === "service";
    else if (g.kindFilter === "humans") kindOk = p.kind === "human";
    return kindOk && (g.roleFilter === null || p.roles.includes(g.roleFilter));
  };
}

/** Compute mentions and recipients for `body` sent to `given` by `ip.me`. */
export function fanOut(ip: InProject, given: Chat, body: string, ask: WakeAsk): FanOut {
  // The directory revision, read before anything is resolved; then the
  // audience is read again AFTER it, so any change since shows in the
  // revision and the send is refused.
  const directory =
    given.kind === "group" && !given.builtin ? directoryRev(ip.db, given.id, dbNow(ip.db)) : null;
  const chat = directory !== null ? groupChat(ip, given.id) : given;
  // An agent whose owner has no place in the group gets nothing from it.
  // Members of other projects and A2A peers are never local deliveries.
  const audience = chat.members.filter(
    (p) =>
      p.id !== ip.me.id &&
      p.kind !== "remote" &&
      p.kind !== "a2a" &&
      (p.kind === "human" ||
        chat.kind === "dm" ||
        chat.builtin ||
        ownerRoleIn(ip.db, p, chat.id) !== null),
  );
  let remote: RemoteMember[] = [];
  if (chat.kind === "group" && !chat.builtin) {
    remote = remoteAudience(ip.db, chat.id).filter((r) => r.principal_id !== ip.me.id);
  } else if (chat.kind === "dm") {
    remote = chat.members
      .filter((p) => p.kind === "remote" && p.id !== ip.me.id)
      .map((p) => ({ principal_id: p.id, alias: "", name: p.name, roles: [] }));
  }
  // First reason wins: the order is the priority.
  const reason: (string | null)[] = audience.map(() => null);
  const rreason: (string | null)[] = remote.map(() => null);
  const wake = (i: number, why: string) => {
    if (reason[i] === null) reason[i] = why;
  };
  const rwake = (i: number, why: string) => {
    if (rreason[i] === null) rreason[i] = why;
  };
  const mentions: Mention[] = [];
  for (const m of parseMentions(body)) {
    if (m.kind === "principal") {
      if (m.project !== null && m.project.toLowerCase() !== ip.project.name.toLowerCase()) {
        // Another project's member: only a seated one, by the directory.
        const project = m.project;
        const i = remote.findIndex(
          (r) =>
            r.alias.toLowerCase() === project.toLowerCase() &&
            r.name.toLowerCase() === m.name.toLowerCase(),
        );
        const r = remote[i];
        if (r !== undefined) {
          rwake(i, "mentioned");
          mentions.push({ kind: "principal", target: r.principal_id, resolved: [r.principal_id] });
        }
        continue;
      }
      const p = principalByName(ip.db, m.name);
      if (p === null) continue;
      // A mention never adds a reader: outside the chat it wakes nobody.
      const i = audience.findIndex((a) => a.id === p.id);
      if (i >= 0) wake(i, "mentioned");
      mentions.push({ kind: "principal", target: p.id, resolved: i >= 0 ? [p.id] : [] });
    } else {
      const resolved: string[] = [];
      audience.forEach((a, i) => {
        if (a.roles.includes(m.name)) {
          wake(i, "role");
          resolved.push(a.id);
        }
      });
      remote.forEach((r, i) => {
        if (r.roles.includes(m.name)) {
          rwake(i, "role");
          resolved.push(r.principal_id);
        }
      });
      mentions.push({ kind: "role", target: m.name, resolved });
    }
  }
  const replied = ask.reply_to_sender;
  if (replied !== null) {
    const i = audience.findIndex((a) => a.id === replied);
    if (i >= 0 && (ip.me.kind === "human" || audience[i]?.kind === "human")) wake(i, "reply");
    const r = remote.findIndex((x) => x.principal_id === replied);
    if (r >= 0) rwake(r, "reply");
  }
  if (chat.kind === "dm") {
    // But not the agent that an agent replies to: only an address in the message does.
    audience.forEach((a, i) => {
      const quiet = ip.me.kind !== "human" && a.kind !== "human" && replied === a.id;
      if (!quiet) wake(i, "dm");
    });
    for (let i = 0; i < remote.length; i++) rwake(i, "dm");
  }
  if (ask.notify !== null) {
    const filter = notifyFilter(ip, chat, ask.notify);
    const resolved: string[] = [];
    audience.forEach((a, i) => {
      if (filter(a)) {
        wake(i, "notify");
        resolved.push(a.id);
      }
    });
    mentions.push({ kind: "selector", target: ask.notify, resolved });
  }
  if (ask.all) {
    // An agent announces only if its owner, NOW, could too (and it has `broadcast`).
    let ownerMay = ip.me.kind === "human";
    if (!ownerMay) {
      const o = agentOwner(ip.db, ip.me.id);
      const owner = o === null ? null : principalByAccount(ip.db, o.owner_account_id);
      ownerMay =
        owner !== null &&
        owner.removed_at === null &&
        isAdmin(owner) &&
        hasCapability(ip.db, ip.me, "broadcast");
    }
    if (!isAdmin(ip.me) || !ownerMay) {
      throw ApiError.scopeForbidden().withHint(
        "Only project owners and admins can wake everyone; mention people or roles instead.",
      );
    }
    for (let i = 0; i < audience.length; i++) wake(i, "announcement");
    for (let i = 0; i < remote.length; i++) rwake(i, "announcement");
    mentions.push({
      kind: "all",
      target: "all",
      resolved: [...audience.map((a) => a.id), ...remote.map((r) => r.principal_id)],
    });
  }
  const remoteOut: Recipient[] = remote.map((r, i) => ({
    principal_id: r.principal_id,
    attention: rreason[i] !== null ? "wake" : "passive",
    reason: rreason[i] ?? null,
  }));
  const recipients: Recipient[] = audience.map((a, i) => {
    let r = reason[i] ?? null;
    const dm = ask.linked_dm;
    if (
      dm !== null &&
      chat.kind === "dm" &&
      a.kind !== "human" &&
      replied !== null &&
      (dm.human === null || replied === a.id)
    ) {
      // The signed hint is resolved on the sending project.
      if (dm.addressed) r = "mentioned";
      else r = dm.human === true ? "reply" : null;
    }
    // The recipient's wake policy turns a wake from an unlisted sender into a passive copy.
    if (r !== null && !mayWake(ip, a)) r = null;
    return { principal_id: a.id, attention: r !== null ? "wake" : "passive", reason: r };
  });
  return { mentions, recipients, remote: remoteOut, directory };
}

/** The whole audience and who of it is woken, as a send's reply lists them. */
export function notified(ip: InProject, fan: FanOut): [number, Record<string, unknown>[]] {
  const woken = [
    ...fan.recipients.map((r) => [r, false] as const),
    ...fan.remote.map((r) => [r, true] as const),
  ].filter(([r]) => r.attention === "wake");
  const out = woken.map(([r, remote]) => {
    const v: Record<string, unknown> = {
      id: r.principal_id,
      name: shownNameOf(ip.db, r.principal_id),
      reason: r.reason,
    };
    if (remote) v.remote = true;
    return v;
  });
  return [fan.recipients.length + fan.remote.length, out];
}

/** A collection counts and freezes its respondents locally; with remote members it would miss them: not yet. */
export function mayCollect(fan: FanOut): void {
  if (fan.remote.length === 0) return;
  throw new ApiError(
    "feature.unavailable",
    "Collecting answers isn't available in a group with members of other projects yet.",
  ).withHint("Ask without `collect`, or in a group of this project only.");
}
