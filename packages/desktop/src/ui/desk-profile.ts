/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An agent's profile on the desk (crates/hitmeup-desktop src/
// desk_profile.rs): opened from a DM with it or Settings › Agents, filled
// from its view and devices; Message opens its DM; its owner or an admin
// pauses or resumes it and revokes a device (twice: asked, then done). The
// server decides every action again.
//
// Each read has a desk-lifetime generation and only the newest asked of this
// project and agent is taken; an action's own re-read supersedes every read
// asked before it. While shown, the profile is read again on each refresh
// (what is not on its way), so a failed read recovers and outside changes
// show; a failed view keeps the last one, marked not up to date. A profile
// of a project the person left goes, and after the projects are found again
// its devices are hidden until read again.

import {
  type Device,
  type Profile,
  profileDevices,
  profileOf,
} from "@hitmeup/desktop-core/src/agent-profile.ts";
import { type HowItRuns, howItRuns } from "@hitmeup/desktop-core/src/agent-runtime.ts";
import type { AgentAct, Res } from "../protocol.ts";
import type { Desk } from "./desk.ts";
import { openPerson } from "./desk-newdm.ts";
import { STOPPED } from "./desk-you.ts";

type Json = Record<string, unknown>;

export class ProfileState {
  view: Res<unknown> | undefined;
  /** Why the view shown is not up to date (its last read failed). */
  stale: string | undefined;
  /** The view shown was read before a disconnect or a resync and not read again since: its runtime is last known. */
  unchecked = false;
  /** Only a read asked after this generation clears `unchecked`. */
  uncheckedAfter = 0;
  devices: Res<unknown> | undefined;
  viewAsked = 0;
  devicesAsked = 0;
  viewPending = false;
  devicesPending = false;
  /** The device a Revoke was asked for: the next Revoke on it is done. */
  confirm: string | undefined;

  constructor(
    readonly project: string,
    readonly agent: string,
  ) {}
}

/** Read again what of the profile is not on its way. */
export function refreshProfile(d: Desk): void {
  const p = d.boards.profile;
  if (p === undefined) return;
  // A read not sent waits for nothing: the next refresh asks it again.
  if (!p.viewPending) {
    p.viewAsked = d.generation();
    p.viewPending = d.ask({
      c: "agent",
      project: p.project,
      agent: p.agent,
      generation: p.viewAsked,
    });
    // Not sent: said (never "Loading…" for what nothing will answer); a view shown stays, said last known.
    if (!p.viewPending) {
      if (p.view?.ok === true) p.stale = STOPPED;
      else p.view = { ok: false, why: STOPPED };
    }
  }
  if (!p.devicesPending) {
    p.devicesAsked = d.generation();
    p.devicesPending = d.ask({
      c: "agent_devices",
      project: p.project,
      agent: p.agent,
      generation: p.devicesAsked,
    });
    if (!p.devicesPending) p.devices = { ok: false, why: STOPPED };
  }
}

/** Show agent `agent`'s profile in `project`. */
export function showProfile(d: Desk, project: string, agent: string): void {
  d.boards.profile = new ProfileState(project, agent);
  d.pane = { pane: "profile" };
  refreshProfile(d);
  d.notify();
}

/** Offline: what is shown is last known until read again. */
export function profileOffline(d: Desk): void {
  const p = d.boards.profile;
  if (p === undefined) return;
  p.unchecked = true;
  p.uncheckedAfter = p.viewAsked;
  // The devices, a privileged list, are hidden until a fresh read; a reply asked before never shows them again.
  p.devices = undefined;
  p.devicesAsked = d.generation();
  p.devicesPending = false;
  p.confirm = undefined;
}

/** The projects now: a profile of a project no longer listed goes (its pane too); else its devices are hidden and everything is read again. */
export function resyncProfile(d: Desk): void {
  const p = d.boards.profile;
  if (p === undefined) return;
  if (!d.projects.some(([id]) => id === p.project)) {
    d.boards.profile = undefined;
    if (d.pane.pane === "profile") d.pane = { pane: "for_you" };
    return;
  }
  p.viewPending = false;
  profileOffline(d);
  refreshProfile(d);
}

const owns = (
  p: ProfileState | undefined,
  project: string,
  agent: string,
  generation: number,
  devices: boolean,
) =>
  p !== undefined &&
  p.project === project &&
  p.agent === agent &&
  (devices ? p.devicesAsked : p.viewAsked) === generation;

/** An agent's view came. */
export function onProfileView(
  d: Desk,
  project: string,
  agent: string,
  generation: number,
  v: Res<unknown>,
): void {
  const p = d.boards.profile;
  if (p === undefined || !owns(p, project, agent, generation, false)) return;
  p.viewPending = false;
  if (!v.ok && p.view?.ok === true) {
    p.stale = v.why;
    return;
  }
  if (generation > p.uncheckedAfter) p.unchecked = false;
  p.view = v;
  p.stale = undefined;
}

/** Its devices came (or why not: a privileged list, so the old one goes on any failure). */
export function onProfileDevices(
  d: Desk,
  project: string,
  agent: string,
  generation: number,
  r: Res<unknown>,
): void {
  const p = d.boards.profile;
  if (p === undefined || !owns(p, project, agent, generation, true)) return;
  p.devicesPending = false;
  // Offline, a privileged list is not shown, even one a read answered meanwhile: read again once connected.
  p.devices = d.offlineUntil === undefined ? r : undefined;
}

/** The profile as shown, once its view is here; or why not. */
export function profile(d: Desk): Res<Profile> | undefined {
  const v = d.boards.profile?.view;
  if (v === undefined) return undefined;
  return v.ok ? { ok: true, value: profileOf(v.value as Json, d.me) } : v;
}

/** How the agent shown runs (whether it runs now is the server's word, current only when read now). */
export function profileRuns(d: Desk): HowItRuns | undefined {
  const p = d.boards.profile;
  if (p?.view?.ok !== true) return undefined;
  return howItRuns(p.view.value as Json, d.offsetMin, p.stale === undefined && !p.unchecked);
}

/** The profile's devices as shown now, or why not. */
export function shownDevices(d: Desk): Res<Device[]> | undefined {
  const r = d.boards.profile?.devices;
  if (r === undefined) return undefined;
  return r.ok ? { ok: true, value: profileDevices(r.value, d.shell.now()) } : r;
}

/** The viewer may act on the agent: its owner, or anyone the server showed its devices to (owner or project admin). */
export function mayAct(d: Desk): boolean {
  const v = profile(d);
  return (v?.ok === true && v.value.mine) || d.boards.profile?.devices?.ok === true;
}

/** Do `act`: every read asked before it no longer counts; its own re-read (as the same generation) is shown next. */
function act(d: Desk, a: AgentAct): void {
  const p = d.boards.profile;
  if (p === undefined) return;
  const g = d.generation();
  p.viewAsked = g;
  p.devicesAsked = g;
  const sent = d.ask({ c: "agent_act", project: p.project, agent: p.agent, act: a, generation: g });
  // Not sent: nothing is waited for, and the stopped network side is said.
  p.viewPending = sent;
  p.devicesPending = sent;
  if (!sent) p.stale = STOPPED;
}

/** Pause a running agent, resume a paused one (owner or admin). */
export function pauseOrResume(d: Desk): void {
  const v = profile(d);
  if (v?.ok !== true || !mayAct(d)) return;
  act(d, v.value.paused ? { act: "resume" } : { act: "pause" });
  d.notify();
}

/** Revoke device `id`: the first time asks, the second does it. */
export function revoke(d: Desk, id: string): void {
  const p = d.boards.profile;
  if (p === undefined) return;
  if (p.confirm !== id) p.confirm = id;
  else {
    p.confirm = undefined;
    act(d, { act: "revoke", device: id });
  }
  d.notify();
}

/** The asked Revoke is not wanted after all. */
export function cancelRevoke(d: Desk): void {
  const p = d.boards.profile;
  if (p !== undefined) p.confirm = undefined;
  d.notify();
}

/** Message: the DM with the agent. */
export function messageAgent(d: Desk): void {
  const p = d.boards.profile;
  const v = profile(d);
  if (p === undefined || v?.ok !== true) return;
  openPerson(d, {
    project: p.project,
    id: v.value.id,
    name: v.value.name,
    kind: "agent",
    roles: [],
  });
}
