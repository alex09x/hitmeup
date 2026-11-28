/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A DM with an agent on the desk (crates/hitmeup-desktop src/desk_agent.rs,
// and the DM's paused state of desk_states.rs). Its panel follows the
// viewer's newest message there (the subject): traced when the subject
// changes, and again on each refresh while the panel is shown, since the
// delivery's state changes with no message in the chat. Each read has a
// desk-lifetime generation; only the newest asked is taken, so a late older
// answer never overwrites a newer one. A read on its way is waited for,
// never superseded by the refresh; the devices and the view are asked again
// on reopening too (a grant may have changed). A failed view keeps the last
// one, said only last known. The panel's text is made in desktop-core
// agent-panel.ts.

import {
  newestOf,
  type Request,
  request,
  type Seen,
  devices as seenDevices,
} from "@hitmeup/desktop-core/src/agent-panel.ts";
import type { ChatRow } from "@hitmeup/desktop-core/src/present.ts";
import type { ChatKey } from "@hitmeup/desktop-core/src/view.ts";
import type { Res } from "../protocol.ts";
import type { Desk } from "./desk.ts";
import { STOPPED } from "./desk-you.ts";

type Json = Record<string, unknown>;

/** The open DM with an agent. */
export class AgentDm {
  /** The viewer's newest message there (id), if any. */
  subject: string | undefined;
  /** The newest trace asked (its generation), and whether it is on its way. */
  asked = 0;
  inFlight = false;
  /** The subject's trace, as last answered: (message, trace). */
  trace: [string, unknown] | undefined;
  devicesAsked = 0;
  devicesPending = false;
  devices: Res<unknown> | undefined;
  /** The agent's view (paused or not), its newest read and whether it is on its way. */
  view: Json | undefined;
  viewAsked = 0;
  viewPending = false;
  /** The read the view shown came from (its generation). */
  viewTaken = 0;
  /** Why the view shown is only the last known (its newest read failed, or a reconnect is reading it again). */
  viewStale: string | undefined;
  /** Why the trace shown is only the last known (its newest read failed). */
  traceStale: string | undefined;
  /** In a narrow window: the panel is opened over the transcript. */
  panelOpen = false;

  constructor(
    readonly key: ChatKey,
    readonly agent: string,
    readonly name: string,
  ) {}
}

const sameKey = (a: ChatKey, b: ChatKey) => a[0] === b[0] && a[1] === b[1];

/** The key of agent `agent` in project `project` among the Resumes on their way. */
const resumeKey = (project: string, agent: string) => `${project}\n${agent}`;

/** A Resume of the open DM's agent is on its way: no other is asked until its own read comes (whatever chat is opened meanwhile). */
export function resuming(d: Desk): boolean {
  const a = d.boards.agent;
  return a !== undefined && d.boards.resumes.has(resumeKey(a.key[0], a.agent));
}

/** Offline: the DM's devices, a privileged list, are hidden, and a reply asked before never shows them again. */
export function agentOffline(d: Desk): void {
  const a = d.boards.agent;
  if (a === undefined) return;
  a.devices = undefined;
  a.devicesAsked = d.generation();
  a.devicesPending = false;
}

/** The open agent DM's agent: (id, name), when its chat is the one shown. */
export function agentOfOpen(d: Desk): [string, string] | undefined {
  const a = d.boards.agent;
  if (a === undefined || d.pane.pane !== "chat" || !sameKey(d.pane.row.key, a.key))
    return undefined;
  return [a.agent, a.name];
}

function askDevices(d: Desk): void {
  const a = d.boards.agent;
  if (a === undefined) return;
  a.devicesAsked = d.generation();
  // Not sent: nothing will answer, so nothing is waited for.
  a.devicesPending = d.ask({
    c: "agent_devices",
    project: a.key[0],
    agent: a.agent,
    generation: a.devicesAsked,
  });
  // Said, never "Loading…" for what nothing will answer (the old list stays hidden).
  if (!a.devicesPending) a.devices = { ok: false, why: STOPPED };
}

function askView(d: Desk): void {
  const a = d.boards.agent;
  // A Resume on its way reads the view itself, after its action: a read asked meanwhile could
  // see the pause before it ends and come after, so none is asked until the Resume's read comes
  // (reopening, a reconnect, the refresh).
  if (a === undefined || resuming(d)) return;
  a.viewAsked = d.generation();
  a.viewPending = d.ask({ c: "agent", project: a.key[0], agent: a.agent, generation: a.viewAsked });
}

/** Chat `row` is opened: a DM proven one-to-one with an agent gets its panel; opening it again reads anew. */
export function watchAgent(d: Desk, row: ChatRow): void {
  const isAgent = row.kind === "agent" && row.key[1].startsWith("dm:");
  if (!isAgent || row.peer === null) {
    d.boards.agent = undefined;
    return;
  }
  const a = d.boards.agent;
  if (a === undefined || !sameKey(a.key, row.key))
    d.boards.agent = new AgentDm(row.key, row.peer[0], row.peer[1]);
  // Opened again: the devices, a privileged list, are hidden until read again (access may have changed).
  else a.devices = undefined;
  askDevices(d);
  askView(d);
  checkTrace(d);
}

/** The projects were found again: the devices shown, a privileged list, are hidden until read again; the view is last known. */
export function resyncAgent(d: Desk): void {
  const a = d.boards.agent;
  if (a === undefined) return;
  if (!d.projects.some(([id]) => id === a.key[0])) {
    d.boards.agent = undefined;
    return;
  }
  a.devices = undefined;
  if (a.view !== undefined && a.viewStale === undefined)
    a.viewStale = "Reconnected; reading it again.";
  // The trace shown may have moved on while disconnected: last known until read again.
  if (a.trace !== undefined && a.traceStale === undefined)
    a.traceStale = "Reconnected; reading it again.";
  askDevices(d);
  // (While a Resume is on its way no view is asked; its read is read again after it.)
  if (resuming(d)) d.boards.rereadAfterResume.add(resumeKey(a.key[0], a.agent));
  askView(d);
  // A trace asked before the reconnect may never be answered: asked again if shown, else no longer waited for
  // (its late answer never counts), so the refresh asks it once the DM is shown again.
  if (agentOfOpen(d) !== undefined) traceSubject(d);
  else {
    a.asked = d.generation();
    a.inFlight = false;
  }
}

function subjectNow(d: Desk, key: ChatKey): string | undefined {
  const m = newestOf((d.live.chat(key) ?? []) as Json[], d.me);
  return typeof m?.id === "string" ? m.id : undefined;
}

function traceSubject(d: Desk): void {
  const a = d.boards.agent;
  if (a === undefined) return;
  if (a.subject === undefined) {
    a.inFlight = false;
    return;
  }
  a.asked = d.generation();
  a.inFlight = d.ask({ c: "trace", project: a.key[0], message: a.subject, generation: a.asked });
  if (!a.inFlight) a.traceStale = STOPPED;
}

/** Trace the subject if it changed (a new request; the last one deleted: none). The old subject's trace goes at once. */
export function checkTrace(d: Desk): void {
  const a = d.boards.agent;
  if (a === undefined || agentOfOpen(d) === undefined) return;
  const now = subjectNow(d, a.key);
  if (a.subject === now) return;
  a.subject = now;
  a.trace = undefined;
  a.traceStale = undefined;
  traceSubject(d);
}

/** The refresh: a shown panel traces its subject again and reads the devices and the view again, each unless on its way. */
export function refreshAgent(d: Desk): void {
  const a = d.boards.agent;
  if (a === undefined || agentOfOpen(d) === undefined) return;
  checkTrace(d);
  if (!a.inFlight) traceSubject(d);
  if (!a.devicesPending) askDevices(d);
  if (!a.viewPending) askView(d);
}

/** A trace came: taken only if it is the newest asked, of the subject. */
export function onAgentTrace(d: Desk, message: string, generation: number, t: Res<unknown>): void {
  const a = d.boards.agent;
  if (a === undefined || a.asked !== generation || a.subject !== message) return;
  a.inFlight = false;
  // A failed read keeps the last trace, said only last known.
  if (t.ok) {
    a.trace = [message, t.value];
    a.traceStale = undefined;
  } else a.traceStale = t.why;
}

/** The agent's devices came (or why not): the panel takes its own newest read. */
export function onDmDevices(
  d: Desk,
  project: string,
  agent: string,
  generation: number,
  r: Res<unknown>,
): void {
  const a = d.boards.agent;
  if (a === undefined || a.key[0] !== project || a.agent !== agent || a.devicesAsked !== generation)
    return;
  a.devicesPending = false;
  // Offline, a privileged list is not shown, even one a read answered meanwhile: read again once connected.
  a.devices = d.offlineUntil === undefined ? r : undefined;
}

/** The agent's view came: the panel takes its own newest read; a failed one keeps the last, said last known. */
export function onDmView(
  d: Desk,
  project: string,
  agent: string,
  generation: number,
  v: Res<unknown>,
): void {
  // The Resume's own read ends its wait, whichever DM is open now and whatever was asked since.
  const k = resumeKey(project, agent);
  const resumed = d.boards.resumes.get(k) === generation;
  if (resumed) d.boards.resumes.delete(k);
  // A reconnect came while it was on its way (kept on the boards: the DM may have been reopened since).
  const reconnected = resumed && d.boards.rereadAfterResume.delete(k);
  const a = d.boards.agent;
  if (a === undefined || a.key[0] !== project || a.agent !== agent) return;
  const again = takeView(a, generation, resumed, v);
  // Its read may be older than what changed while disconnected: said last known until read again.
  if (reconnected && v.ok) a.viewStale = "Reconnected; reading it again.";
  // Read again now: the Resume's own read failed (what it did is unknown), or a reconnect came.
  if (again || reconnected) askView(d);
}

/** Take view read `generation` into `a`; true when it failed as a Resume's own read. */
function takeView(a: AgentDm, generation: number, resumed: boolean, v: Res<unknown>): boolean {
  // The Resume's own read is what is true after it, even when a read asked since (it may
  // have been answered before the action took effect) replaced it: it is taken too.
  // Never over a view read later than it, though (a pause after the Resume, read since).
  if (resumed && a.viewAsked !== generation) {
    if (!v.ok) {
      a.viewStale = v.why;
      return true;
    }
    if (generation > a.viewTaken) {
      a.view = v.value as Json;
      a.viewTaken = generation;
      a.viewStale = undefined;
    }
    return false;
  }
  if (a.viewAsked !== generation) return false;
  a.viewPending = false;
  if (v.ok) {
    a.view = v.value as Json;
    a.viewTaken = generation;
    a.viewStale = undefined;
    return false;
  }
  a.viewStale = v.why;
  return resumed;
}

/** The request panel of the open agent DM, if its subject's trace is here. */
export function requestPanel(d: Desk): Request | undefined {
  const a = d.boards.agent;
  if (a?.trace === undefined || a.subject !== a.trace[0]) return undefined;
  const m = ((d.live.chat(a.key) ?? []) as Json[]).find((x) => x.id === a.trace?.[0]);
  return m === undefined ? undefined : request(m, a.trace[1], a.agent, a.name, d.me, d.offsetMin);
}

/** The agent's devices as shown, or why they are not. */
export function dmDevices(d: Desk): Res<Seen[]> | undefined {
  const r = d.boards.agent?.devices;
  if (r === undefined) return undefined;
  return r.ok ? { ok: true, value: seenDevices(r.value, d.shell.now()) } : r;
}

/** The open DM's agent is paused (as last read): its name, whether the person may resume it (its owner, or anyone shown its devices: an admin), and why that is only last known. */
export function dmPaused(d: Desk): [string, boolean, string | undefined] | undefined {
  const a = d.boards.agent;
  if (a?.view === undefined || agentOfOpen(d) === undefined || a.view.paused !== true)
    return undefined;
  const owner = (a.view.owner as Json | undefined)?.name === d.me;
  return [a.name, owner || a.devices?.ok === true, a.viewStale];
}

/** Resume the open DM's agent (its view and devices come again after, as this action's generation). */
export function resumeFromDm(d: Desk): void {
  const a = d.boards.agent;
  // Once until its read comes: a second click would ask it again and replace the read waited for.
  if (a === undefined || resuming(d) || dmPaused(d)?.[1] !== true) return;
  const g = d.generation();
  a.viewAsked = g;
  a.devicesAsked = g;
  const sent = d.ask({
    c: "agent_act",
    project: a.key[0],
    agent: a.agent,
    act: { act: "resume" },
    generation: g,
  });
  a.viewPending = sent;
  a.devicesPending = sent;
  if (sent) d.boards.resumes.set(resumeKey(a.key[0], a.agent), g);
  else d.status = STOPPED;
  d.notify();
}
