/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How the Settings board's Members, Agents and Invites are drawn
// (crates/hitmeup-desktop src/settings_you_view.rs members_section,
// settings_view.rs agents_section and invites_section): each person with
// their role, the roles one may give them, and Remove (asked once); the
// agents (none yet: how to make one); a role, then the invite link, shown
// once.

import type { Desk } from "./desk.ts";
import {
  chooseInviteRole,
  inviteChoice,
  keep,
  makeInvite,
  removeMember,
  rolesFor,
  setMemberRole,
} from "./desk-members.ts";
import { settingsMembers, settingsProjectName } from "./desk-settings.ts";
import { h } from "./dom.ts";
import { agentReceipt, noAgents } from "./states-view.ts";
import { card, note, pill, removeButton, said } from "./you-view.ts";

const str = (v: unknown, key: string) => {
  const x = (v as Record<string, unknown> | null)?.[key];
  return typeof x === "string" ? x : undefined;
};

export function membersSection(d: Desk): HTMLElement {
  const doc = d.doc;
  const s = d.boards.settings;
  const people = (settingsMembers(d) ?? []).filter((m) => m.kind === "human");
  const rows = people.map((m) => {
    const roles = rolesFor(d, m.id);
    const current = m.role ?? "";
    const key = `member:${m.id}`;
    return h(
      doc,
      "div",
      { class: "row", test: `member-${m.id}` },
      h(doc, "div", { class: "name" }, m.name),
      h(doc, "div", { class: "muted" }, current),
      ...roles.map((r) =>
        pill(doc, `role-${m.id}-${r}`, r, current === r, () => setMemberRole(d, m.id, r)),
      ),
      roles.length === 0
        ? null
        : removeButton(
            doc,
            key,
            s?.confirm === key,
            "Remove",
            "Remove now",
            () => removeMember(d, m.id),
            () => keep(d),
          ),
    );
  });
  return card(
    doc,
    "Members",
    ...rows,
    note(
      doc,
      "Removing a member ends their access, deliveries and sessions at once; their agents pause.",
    ),
    said(doc, s?.done, "settings-done"),
  );
}

export function agentsSection(d: Desk): HTMLElement {
  const doc = d.doc;
  const members = settingsMembers(d);
  // The members not read yet: not "none".
  if (members === undefined) return card(doc, "Agents", note(doc, "Loading the members…"));
  const name = settingsProjectName(d) ?? "";
  const agents = members.filter((m) => m.kind === "agent");
  // None yet (the States board): how to make and enroll one.
  if (agents.length === 0) return noAgents(d, name);
  return card(
    doc,
    "Agents",
    ...agents.map((m) =>
      pill(doc, `agent-${m.id}`, m.name, false, () => d.boards.openProfile(m.project, m.id)),
    ),
    agentReceipt(d, name) ?? null,
  );
}

function invite(d: Desk): HTMLElement | null {
  const doc = d.doc;
  const r = d.boards.settings?.invite;
  if (r === undefined) return null;
  if (!r.ok) return said(doc, r.why, "invite-error");
  const url = str(r.value, "url") ?? "";
  const until = str(r.value, "expires_at") ?? "";
  // The role the SERVER granted, whatever is chosen now.
  const role = str(r.value, "role") ?? "?";
  return h(
    doc,
    "div",
    { class: "made" },
    h(doc, "div", { class: "bold", test: "invite-grant" }, `Invite made: joins as ${role}`),
    h(doc, "div", { test: "invite-url" }, url),
    note(doc, `Works once, until ${until}. It is shown only now: copy it.`),
    pill(doc, "invite-copy", "Copy the link", false, () => d.shell.copy(url)),
  );
}

export function invitesSection(d: Desk): HTMLElement {
  const doc = d.doc;
  const [roles, chosen] = inviteChoice(d);
  return card(
    doc,
    "Invites",
    note(doc, "An invite lets one person join with the role chosen (never above your own)."),
    h(
      doc,
      "div",
      { class: "row" },
      ...roles.map((r) => pill(doc, `invite-${r}`, r, r === chosen, () => chooseInviteRole(d, r))),
    ),
    pill(doc, "invite-make", d.boards.settings?.inviting ? "Making…" : "Make an invite", true, () =>
      makeInvite(d),
    ),
    invite(d),
  );
}
