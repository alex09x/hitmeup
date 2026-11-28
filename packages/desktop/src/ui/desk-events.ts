/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the network learned, taken in by the desk (crates/hitmeup-desktop
// src/desk_events.rs): each event to the part of the desk it is for; the
// projects and chat lists kept here. The network side's Live comes whole
// after each change and replaces this window's copy.

import { membersFromList } from "@hitmeup/desktop-core/src/jump.ts";
import { lostAccess } from "@hitmeup/desktop-core/src/notices.ts";
import { sidebarOf } from "@hitmeup/desktop-core/src/present.ts";
import { type ChatKey, type Entry, Live, type Snapshot } from "@hitmeup/desktop-core/src/view.ts";
import type { Event } from "../protocol.ts";
import { NETWORK_STOPPED } from "../protocol.ts";
import { type Desk, k, sameKey } from "./desk.ts";
import { fenceChat, onUpload, retainFiles, unfenceChat } from "./desk-attach.ts";
import { onBoard } from "./desk-board-link.ts";
import { onGroup } from "./desk-group.ts";
import { onMenuTrace, onPinned } from "./desk-menu.ts";
import { reconcileNewDms } from "./desk-newdm.ts";
import { retainReplies } from "./desk-reply.ts";
import { onResults, resultsChanged, resultsChatLoaded, retainResults } from "./desk-results.ts";
import { kept, keptInOutbox } from "./desk-send.ts";
import { onAgentCreated, onConnection, retainNewAgents } from "./desk-states.ts";

/** Take in what the network learned. */
export function onEvent(d: Desk, ev: Event): void {
  switch (ev.e) {
    case "projects":
      setProjects(d, ev.projects);
      retainNewAgents(d);
      retainReplies(d);
      retainFiles(d);
      retainResults(d);
      break;
    case "chats":
      setChats(d, ev.project, ev.chats);
      break;
    case "members":
      if (d.projects.some(([id]) => id === ev.project))
        d.members.set(ev.project, membersFromList(ev.project, ev.members));
      break;
    case "status":
      // The network side stopped before this desk ever connected: what it was started for (a CA
      // file just saved) is said (Root sets it).
      if (ev.line === NETWORK_STOPPED && !d.everConnected) d.onStoppedUnstarted?.();
      if (ev.line === "connected") d.everConnected = true;
      d.status = ev.line;
      break;
    case "connection":
      if (ev.offline === undefined) d.everConnected = true;
      onConnection(d, ev.offline);
      break;
    case "pinned":
      onPinned(d, ev.generation, ev.result);
      break;
    case "results":
      onResults(d, ev.generation, ev.result);
      break;
    case "upload":
      onUpload(d, ev.file, ev.state);
      break;
    case "message_changed":
      resultsChanged(d, ev.project, ev.message);
      break;
    case "group":
      onGroup(d, ev.project, ev.group, ev.generation, ev.result, ev.added);
      break;
    case "agent_created":
      onAgentCreated(d, ev.project, ev.generation, ev.result);
      break;
    case "changed":
      d.live = Live.from(ev.live as Snapshot);
      break;
    case "kept":
      kept(d, ev.submission, ev.result);
      break;
    case "outbox":
      d.outbox = ev.result.ok ? { ok: true, value: ev.result.value as Entry[] } : ev.result;
      keptInOutbox(d);
      break;
    case "takeover":
      d.takeover = ev.why;
      break;
    case "trace":
      // The menu's own trace, or the agent DM's (each takes only its own generation).
      onMenuTrace(d, ev.message, ev.generation, ev.trace);
      break;
    case "chat_loaded": {
      const key = ev.key as ChatKey;
      // Its results are read again (no text outlives the chat).
      resultsChatLoaded(d, key);
      unfenceChat(d, key);
      d.loadNotes.delete(k(key));
      break;
    }
    case "chat_failed": {
      const key = ev.key as ChatKey;
      // No longer readable: a reply chosen there goes too.
      if (ev.gone) {
        retainReplies(d, key);
        retainFiles(d, key);
        fenceChat(d, key);
        retainResults(d, key);
      }
      d.loadNotes.set(
        k(key),
        ev.gone ? lostAccess(chatRef(d, key)) : `Could not load this chat; trying again. ${ev.why}`,
      );
      break;
    }
    case "board":
      onBoard(d, ev.result);
      break;
    case "sign_in":
      if (!d.signedOut) {
        d.signedOut = true;
        d.onSignInNeeded(ev.why);
      }
      break;
    default:
      break;
  }
  // The other boards take their part of every event (the projects found again, their own reads).
  d.boards.onEvent(ev);
}

/** The projects now: what belonged to a project that is gone goes too (its sidebar, its drafts, its open chat). */
function setProjects(d: Desk, p: [string, string][]): void {
  const ids = new Set(p.map(([id]) => id));
  const keep = <V>(m: Map<string, V>, of: (v: V, key: string) => string) => {
    for (const [key, v] of [...m]) if (!ids.has(of(v, key))) m.delete(key);
  };
  keep(d.sidebars, (_, id) => id);
  keep(d.members, (_, id) => id);
  keep(d.restored, ([key]) => key[0]);
  for (const [s, c] of [...d.composers]) {
    const row = d.targets.get(c);
    if (row !== undefined && !ids.has(row.key[0])) {
      d.composers.delete(s);
      d.targets.delete(c);
    }
  }
  const projectOf = (_: string, s: string) => s.split("\n")[0] ?? "";
  keep(d.loadNotes, projectOf);
  keep(d.sendNotes, projectOf);
  if (d.pane.pane === "chat" && !ids.has(d.pane.row.key[0])) d.pane = { pane: "for_you" };
  if (d.current === undefined || !ids.has(d.current)) d.current = p[0]?.[0];
  d.unchecked = new Set(ids);
  d.projects = p;
}

/** How chat `key` is named (`#release`, a DM's name), or "this chat". */
function chatRef(d: Desk, key: ChatKey): string {
  const sb = d.sidebars.get(key[0]);
  return (
    (sb && [...sb.groups, ...sb.direct].find((r) => sameKey(r.key, key))?.reference) ?? "this chat"
  );
}

/** A chat list, for a project still listed. */
function setChats(d: Desk, project: string, page: unknown): void {
  if (!d.projects.some(([id]) => id === project)) return;
  d.sidebars.set(project, sidebarOf(project, page));
  d.unchecked.delete(project);
  reconcileNewDms(d, project);
}
