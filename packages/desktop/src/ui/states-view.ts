/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How the States board's states are drawn (crates/hitmeup-desktop
// src/states_view.rs): the offline banner (its countdown and Retry now),
// nothing for you, a new chat with no message yet (a group: add members, add
// an agent), and no agents in a project yet (make one, then enroll it on its
// machine).

import type { ChatRow } from "@hitmeup/desktop-core/src/present.ts";
import type { Desk } from "./desk.ts";
import {
  addToGroup,
  groupAdded,
  groupCandidates,
  groupPending,
  groupRole,
  groupUnread,
} from "./desk-group.ts";
import {
  createAgent,
  newAgentInput,
  newAgentPending,
  newAgentResult,
  offlineLine,
  offlineUntrusted,
  retryNow,
  signInForCertificate,
} from "./desk-states.ts";
import { button, h } from "./dom.ts";

const note = (doc: Document, text: string, test?: string) =>
  h(doc, "div", { class: "note", test }, text);

/** A centered empty state: a title and what fills it. */
function empty(
  doc: Document,
  test: string,
  title: string,
  says: string,
  ...more: HTMLElement[]
): HTMLElement {
  return h(
    doc,
    "div",
    { class: "empty", test },
    h(doc, "div", { class: "title" }, title),
    h(doc, "div", { class: "muted says" }, says),
    ...more,
  );
}

/** The banner while offline: when it is tried again, and Retry now. */
export function offlineBanner(d: Desk): HTMLElement | undefined {
  const line = offlineLine(d);
  if (line === undefined) return undefined;
  const doc = d.doc;
  // A certificate not trusted: the way to give its CA file.
  const ca = offlineUntrusted(d)
    ? [
        button(doc, "Settings › Servers", true, () => d.boards.show("servers"), "open-servers"),
        button(
          doc,
          "Sign in again with a CA file",
          false,
          () => signInForCertificate(d),
          "reauth-ca",
        ),
      ]
    : [];
  return h(
    doc,
    "div",
    { class: "offline", test: "offline" },
    h(doc, "div", { class: "grow" }, line),
    ...ca,
    button(doc, "Retry now", false, () => retryNow(d), "retry-now"),
  );
}

/** Nothing for you. */
export const nothingForYou = (d: Desk) =>
  empty(
    d.doc,
    "nothing-for-you",
    "Nothing for you",
    "When someone mentions you, writes to you directly or replies to you, it lands here.",
  );

/** For you, not read yet on this connection (offline, or on its way). */
export const forYouUnread = (d: Desk) => note(d.doc, "Reading what is for you…", "for-you-unread");

/** A chat with no message yet; a group says how to fill it. */
export function emptyChat(d: Desk, row: ChatRow): HTMLElement {
  const doc = d.doc;
  if (!row.key[1].startsWith("group:"))
    return empty(doc, "empty-chat", row.label, "No messages yet. Say hello below.");
  const p = row.key[0];
  return empty(
    doc,
    "empty-chat",
    row.label,
    "A new group: only its members read it and are woken here. Add the people and agents who work here; mention a role like %qa to wake them all.",
    groupAdds(d),
    // Not in the project yet: these work on the project; then add them here.
    note(
      doc,
      "Someone not in the project yet? Invite them to the project, or make an agent; then add them here.",
    ),
    h(
      doc,
      "div",
      { class: "row" },
      button(
        doc,
        "Invite to the project",
        false,
        () => d.boards.openSettings(p, "invites"),
        "add-members",
      ),
      button(doc, "Make an agent", false, () => d.boards.openSettings(p, "agents"), "add-agent"),
    ),
  );
}

/** The project members not in the open group, each with Add; or why they are not shown. */
function groupAdds(d: Desk): HTMLElement {
  const doc = d.doc;
  const busy = groupPending(d);
  const candidates = groupCandidates(d);
  const unread = groupUnread(d);
  let list: HTMLElement;
  if (candidates !== undefined && candidates.length === 0)
    list = note(doc, "Everyone in the project is in this group.");
  else if (candidates !== undefined)
    list = h(
      doc,
      "div",
      { class: "col" },
      ...candidates.map((m) =>
        h(
          doc,
          "div",
          { class: "row spread" },
          `${m.name} (${m.kind})`,
          button(
            doc,
            busy ? "Adding…" : "Add",
            true,
            () => addToGroup(d, m),
            `group-add-${m.name}`,
          ),
        ),
      ),
    );
  else if (unread !== undefined)
    list = h(doc, "div", { class: "pink" }, `Could not read this group: ${unread} Trying again.`);
  else list = note(doc, "Reading this group's members…");
  // Members shown, but the newest read failed: said, asked again.
  const stale =
    candidates !== undefined && unread !== undefined
      ? note(doc, `Not up to date: ${unread} Trying again.`, "group-stale")
      : null;
  // An add keeps a seat set meanwhile (its role is said).
  const r = groupAdded(d);
  let added: HTMLElement | null = null;
  if (r !== undefined && r.ok) {
    const role = groupRole(d, r.value);
    added = note(
      doc,
      role !== undefined && role !== "member"
        ? `${r.value} was already in this group, as ${role}.`
        : `${r.value} is in this group now.`,
    );
  } else if (r !== undefined) added = h(doc, "div", { class: "pink" }, `Not added: ${r.why}`);
  return h(
    doc,
    "div",
    { class: "group-adds", test: "group-adds" },
    h(doc, "div", { class: "bold" }, "Add to this group"),
    list,
    stale,
    added,
  );
}

/** What became of the settings' project's agent making: the agent's own enroll command, or why not. */
export function agentReceipt(d: Desk, projectName: string): HTMLElement | undefined {
  const r = newAgentResult(d);
  if (r === undefined) return undefined;
  if (!r.ok) return h(d.doc, "div", { class: "pink" }, r.why);
  return note(
    d.doc,
    `${r.value} is made. On the machine it works on, run: hmu agent enroll ${projectName}/${r.value}`,
    "agent-made",
  );
}

/** No agents in the settings' project yet: make one, then enroll it. */
export function noAgents(d: Desk, projectName: string): HTMLElement {
  const doc = d.doc;
  const input = newAgentInput(d);
  const busy = newAgentPending(d);
  return h(
    doc,
    "div",
    { class: "card" },
    h(doc, "div", { class: "bold", test: "no-agents" }, `No agents in ${projectName} yet`),
    note(
      doc,
      "An agent is a member with a name, an owner and its own keys. Make one, then run this on the machine it works on:",
    ),
    h(doc, "div", { class: "code-line" }, `hmu agent enroll ${projectName}/<agent name>`),
    h(
      doc,
      "div",
      { class: "row" },
      h(doc, "div", { class: "grow field" }, input.el),
      button(
        doc,
        busy ? "Making…" : "Create an agent",
        true,
        () => createAgent(d, input.text()),
        "create-agent",
      ),
    ),
    agentReceipt(d, projectName),
  );
}
