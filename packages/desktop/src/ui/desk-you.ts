/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// "You" on the desk (crates/hitmeup-desktop src/desk_you.rs): the account's
// devices and passkeys, a pane of its own reached from the rail with or
// without any project. The network side does the account's reads and
// actions in the order asked, so answers come in that order: each answer
// newer than the last taken is taken (an action's own read-back included).
// A failed read is asked again on the refresh; after the projects are found
// again the lists are hidden and read again; a removal is asked once, then
// done; a stopped network side is said.

import {
  type MyDevice,
  myDevices,
  type Passkey,
  passkeyKept,
  passkeys,
} from "@hitmeup/desktop-core/src/settings-you.ts";
import type { Res, YouAct } from "../protocol.ts";
import type { Desk } from "./desk.ts";

/** Said when the network side is gone (Settings, You). */
export const STOPPED = "The network side stopped; restart hitmeup to try again.";

/** The account's devices and passkeys, as shown. */
export type Yours = [MyDevice[], Passkey[]];

export class YouState {
  /** The lists as last taken (the two pages), or why not. */
  lists: Res<[unknown, unknown]> | undefined;
  /** Why the lists shown are not up to date, if they are not. */
  stale: string | undefined;
  /** The newest answer taken, the newest read asked. */
  taken = 0;
  asked = 0;
  /** No answer below this is taken: raised when the projects are found again. */
  floor = 0;
  /** The action on its way (its generation). */
  acting: number | undefined;
  /** What a removal waits to be confirmed for (`device:<id>`, `passkey:<id>`). */
  confirm: string | undefined;
  /** What became of the last action. */
  done: string | undefined;
}

const state = (d: Desk) => d.boards.you;

/** Show "You" and read the lists. */
export function showYou(d: Desk): void {
  const s = state(d);
  d.pane = { pane: "you" };
  s.confirm = undefined;
  s.done = undefined;
  readYou(d);
  d.notify();
}

function stopped(d: Desk): void {
  const s = state(d);
  if (s.lists?.ok === true) s.stale = STOPPED;
  else s.lists = { ok: false, why: STOPPED };
}

/** Read the account's devices and passkeys (a new generation). */
export function readYou(d: Desk): void {
  const s = state(d);
  const g = d.generation();
  s.asked = g;
  if (!d.ask({ c: "you", generation: g })) {
    s.asked = s.taken;
    stopped(d);
  }
}

const reading = (s: YouState) => s.asked > s.taken;

/** The refresh: lists that failed to read are read again, when nothing is on its way. */
export function refreshYou(d: Desk): void {
  const s = state(d);
  const failedWhy = s.lists?.ok === false ? s.lists.why : undefined;
  const failed = s.stale !== undefined || failedWhy !== undefined;
  const isStopped = s.stale === STOPPED || failedWhy === STOPPED;
  if (d.pane.pane === "you" && failed && !isStopped && !reading(s)) readYou(d);
}

/**
 * The projects were found again: the lists are hidden until read again
 * (another session may have changed them), and nothing asked before now is
 * taken any more; shown, they are read again.
 */
export function resyncYou(d: Desk): void {
  const s = state(d);
  s.lists = undefined;
  s.stale = undefined;
  // A removal asked before is asked again once the lists are read again.
  s.confirm = undefined;
  s.floor = d.generation();
  s.taken = Math.max(s.taken, s.floor);
  if (d.pane.pane === "you") readYou(d);
}

/** The lists came (or why not): taken if newer than the last taken and not from before the last resync. */
export function onYou(d: Desk, generation: number, r: Res<[unknown, unknown]>): void {
  const s = state(d);
  if (generation < s.floor || (generation <= s.taken && s.taken !== 0)) return;
  s.taken = generation;
  if (r.ok) {
    s.lists = r;
    s.stale = undefined;
  } else if (s.lists?.ok === true) s.stale = r.why;
  else s.lists = r;
}

/** An account action was done (or why not). */
export function onYouActed(d: Desk, generation: number, r: Res<null>): void {
  const s = state(d);
  if (s.acting !== generation) return;
  s.acting = undefined;
  s.done = r.ok ? "Done." : `Not done: ${r.why}`;
}

/** The account's devices (this one first) and passkeys, or why not. */
export function yours(d: Desk): Res<Yours> | undefined {
  const l = state(d).lists;
  if (l === undefined) return undefined;
  if (!l.ok) return l;
  const now = d.shell.now();
  return { ok: true, value: [myDevices(l.value[0], now), passkeys(l.value[1], now)] };
}

/** Why the account's only passkey can't be removed, if it can't. */
export function keptPasskey(d: Desk): string | undefined {
  const l = state(d).lists;
  return l?.ok === true ? passkeyKept(l.value[1]) : undefined;
}

/** Ask for `what` once: true when it was asked already (do it now). Never while an action is on its way: its answer is said first. */
function confirmed(s: YouState, what: string): boolean {
  if (s.acting !== undefined) {
    s.done = "Waiting for the last change first.";
    return false;
  }
  if (s.confirm === what) {
    s.confirm = undefined;
    return true;
  }
  s.confirm = what;
  s.done = undefined;
  return false;
}

/** The asked removal is not wanted after all. */
export function keepMine(d: Desk): void {
  state(d).confirm = undefined;
  d.notify();
}

function act(d: Desk, a: YouAct): void {
  const s = state(d);
  const g = d.generation();
  s.asked = g;
  s.acting = g;
  if (!d.ask({ c: "you_act", act: a, generation: g })) {
    s.asked = s.taken;
    s.acting = undefined;
    s.done = STOPPED;
  }
}

/** Revoke device `id`: asked once, then done. */
export function revokeMyDevice(d: Desk, id: string): void {
  if (confirmed(state(d), `device:${id}`)) act(d, { act: "revoke_device", device: id });
  d.notify();
}

/** Remove passkey `id`: asked once, then done (never the only one while no recovery code is left: said instead). */
export function removePasskey(d: Desk, id: string): void {
  const why = keptPasskey(d);
  if (why !== undefined) state(d).done = why;
  else if (confirmed(state(d), `passkey:${id}`)) act(d, { act: "remove_passkey", passkey: id });
  d.notify();
}
