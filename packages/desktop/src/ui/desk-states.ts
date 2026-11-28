/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The States board on the desk (crates/hitmeup-desktop src/desk_states.rs):
// offline (until when the connection is tried again, a countdown that moves
// each second, Retry now, signing in again for a certificate not trusted) and
// making an agent from the empty Agents section (once at a time per project,
// its answer bound to its generation, a stopped network side said). The
// empty states themselves are drawn in states-view.ts.

import { offlineLine as coreOfflineLine, untrusted } from "@hitmeup/desktop-core/src/notices.ts";
import { Composer } from "../composer.ts";
import type { Res } from "../protocol.ts";
import type { Desk } from "./desk.ts";
import { STOPPED } from "./desk-attach.ts";

/** One project's agent making. */
type Made = { asked: number; pending: boolean; result?: Res<string> };

export class StatesState {
  /** The new agent's name field (made when first shown). */
  input: Composer | undefined;
  /** Per project, so an answer is shown only in its own project and one never blocks another. */
  forms = new Map<string, Made>();
}

/** Offline until when (ms) and why, or connected. */
export function onConnection(d: Desk, offline: { until: number; why: string } | undefined): void {
  // Offline: what the profile shows is last known until read again.
  if (offline !== undefined) d.boards.offline();
  d.offlineUntil = offline?.until;
  d.offlineWhy = offline?.why ?? "";
}

/** Whole seconds until the next try, if offline. */
export function offlineFor(d: Desk): number | undefined {
  if (d.offlineUntil === undefined) return undefined;
  return Math.ceil(Math.max(d.offlineUntil - d.shell.now(), 0) / 1000);
}

/** The offline banner's line (a certificate not trusted said so). */
export function offlineLine(d: Desk): string | undefined {
  const s = offlineFor(d);
  return s === undefined ? undefined : coreOfflineLine(d.offlineWhy, d.server, s);
}

/** Whether the connection waits on a certificate this computer does not trust. */
export const offlineUntrusted = (d: Desk) =>
  d.offlineUntil !== undefined && untrusted(d.offlineWhy);

/** Sign in again to give the server's CA file: the drafts and unsent messages are handed over as for any sign-in again. */
export function signInForCertificate(d: Desk): void {
  if (offlineUntrusted(d) && !d.signedOut) {
    d.signedOut = true;
    d.onSignInNeeded(d.offlineWhy);
  }
}

/** Try connecting again now. */
export function retryNow(d: Desk): void {
  if (d.offlineUntil !== undefined) {
    d.ask({ c: "retry_now" });
    d.offlineUntil = d.shell.now();
  }
  d.notify();
}

/** The new agent's name field. */
export function newAgentInput(d: Desk): Composer {
  if (d.states.input !== undefined) return d.states.input;
  const input = new Composer(d.doc, "builder");
  input.onSubmit = (t) => createAgent(d, t);
  d.states.input = input;
  return input;
}

/** Make an agent named `name` in the settings' project (once at a time). */
export function createAgent(d: Desk, given: string): void {
  const name = given.trim();
  const project = d.boards.settingsProject();
  if (project === undefined || name === "" || d.states.forms.get(project)?.pending) return;
  const g = d.generation();
  d.states.forms.set(project, { asked: g, pending: true });
  if (!d.ask({ c: "create_agent", project, name, generation: g }))
    d.states.forms.set(project, { asked: g, pending: false, result: { ok: false, why: STOPPED } });
  d.notify();
}

/** An agent was made (or why not): taken by its own project, if it is the newest asked there. */
export function onAgentCreated(
  d: Desk,
  project: string,
  generation: number,
  r: Res<[string, string]>,
): void {
  const m = d.states.forms.get(project);
  if (m === undefined || m.asked !== generation) return;
  m.pending = false;
  m.result = r.ok ? { ok: true, value: r.value[1] } : r;
}

/** The projects now: a project left takes its agent making with it. */
export function retainNewAgents(d: Desk): void {
  const ids = new Set(d.projects.map(([id]) => id));
  for (const p of [...d.states.forms.keys()]) if (!ids.has(p)) d.states.forms.delete(p);
}

const settingsForm = (d: Desk) => {
  const p = d.boards.settingsProject();
  return p === undefined ? undefined : d.states.forms.get(p);
};

/** What became of the settings' project's agent making: the agent's name, or why not. */
export const newAgentResult = (d: Desk) => settingsForm(d)?.result;

export const newAgentPending = (d: Desk) => settingsForm(d)?.pending === true;
