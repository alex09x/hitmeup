/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Members and invites on the Settings board (crates/hitmeup-desktop src/
// desk_members.rs, desk_invite.rs). A role is given in one step, within
// one's own; a removal is asked once, then done; an answer is said only if
// it is of the newest action asked in these settings. An invite takes a role
// up to one's own, one at a time (the role can't change meanwhile); its
// answer is taken only if it is the newest asked, so an earlier visit's
// invite never shows in a later one; the link shows the role the SERVER
// granted. A stopped network side is said; the server decides every action
// again.

import { inviteRoles } from "@hitmeup/desktop-core/src/settings.ts";
import { mayRemove, rolesToGive } from "@hitmeup/desktop-core/src/settings-you.ts";
import type { MemberAct, Res } from "../protocol.ts";
import type { Desk } from "./desk.ts";
import { settingsMembers, settingsOf, settingsRole } from "./desk-settings.ts";
import { STOPPED } from "./desk-you.ts";

/** The asked removal is not wanted after all. */
export function keep(d: Desk): void {
  const s = d.boards.settings;
  if (s !== undefined) s.confirm = undefined;
  d.notify();
}

const memberOf = (d: Desk, id: string) => (settingsMembers(d) ?? []).find((m) => m.id === id);

/** The roles the person may give `member` here (none: no change). */
export function rolesFor(d: Desk, member: string): string[] {
  const m = memberOf(d, member);
  return m === undefined ? [] : rolesToGive(settingsRole(d), m.role, m.name === d.me);
}

function memberAct(d: Desk, member: string, act: MemberAct): void {
  const s = d.boards.settings;
  if (s === undefined) return;
  const g = d.generation();
  s.done = undefined;
  // A new action supersedes a removal waiting to be confirmed: it is asked again.
  s.confirm = undefined;
  s.memberAsked = g;
  if (!d.ask({ c: "member_act", project: s.project, member, act, generation: g })) s.done = STOPPED;
}

/** Give `member` role `role`. */
export function setMemberRole(d: Desk, member: string, role: string): void {
  if (rolesFor(d, member).includes(role)) memberAct(d, member, { act: "role", role });
  d.notify();
}

/** Remove `member`: asked once, then done. */
export function removeMember(d: Desk, member: string): void {
  const m = memberOf(d, member);
  const s = d.boards.settings;
  if (m === undefined || s === undefined || !mayRemove(settingsRole(d), m.role, m.name === d.me))
    return;
  const what = `member:${member}`;
  if (s.confirm === what) {
    s.confirm = undefined;
    memberAct(d, member, { act: "remove" });
  } else {
    s.confirm = what;
    s.done = undefined;
  }
  d.notify();
}

/** A member action was done (or why not): said if it is the newest asked in these settings. */
export function onMemberActed(d: Desk, project: string, generation: number, r: Res<null>): void {
  // The settings shown, or kept aside: the answer reaches them either way.
  const s = settingsOf(d, project);
  if (s !== undefined && s.memberAsked === generation)
    s.done = r.ok ? "Done." : `Not done: ${r.why}`;
}

/** The roles an invite may give here, and the one chosen. */
export function inviteChoice(d: Desk): [string[], string] {
  const roles = inviteRoles(settingsRole(d));
  const s = d.boards.settings;
  // A role no longer given here (the person's own changed): member, as chosen and as sent.
  if (s !== undefined && !s.inviting && !roles.includes(s.inviteRole)) s.inviteRole = "member";
  return [roles, s?.inviteRole ?? "member"];
}

/** Choose the role (not while an invite is asked). */
export function chooseInviteRole(d: Desk, role: string): void {
  const s = d.boards.settings;
  if (s !== undefined && !s.inviting) s.inviteRole = role;
  d.notify();
}

/** Make an invite (once at a time). */
export function makeInvite(d: Desk): void {
  const s = d.boards.settings;
  if (s === undefined || s.inviting) return;
  inviteChoice(d);
  const g = d.generation();
  s.inviting = true;
  s.invite = undefined;
  s.inviteAsked = g;
  if (!d.ask({ c: "invite", project: s.project, role: s.inviteRole, generation: g })) {
    s.inviting = false;
    s.invite = { ok: false, why: STOPPED };
  }
  d.notify();
}

/** An invite came (shown once: it is not kept): only the newest asked of these settings. */
export function onInvited(d: Desk, project: string, generation: number, r: Res<unknown>): void {
  // The settings shown, or kept aside: the answer reaches them either way (never left "Making…").
  const s = settingsOf(d, project);
  if (s !== undefined && s.inviteAsked === generation) {
    s.inviting = false;
    s.invite = r;
  }
}
