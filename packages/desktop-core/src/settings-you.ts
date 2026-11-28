/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Settings board's "You" and member rules
// (crates/hitmeup-desktop-core/src/settings_you.rs), without a window: the
// account's devices (`GET /v1/me/devices`, this one marked) and passkeys
// (`GET /v1/me/passkeys`), and what a person may do to a member. The server
// decides every action again.

import { ago, minutesSince } from "./agent-panel.ts";
import { at, type Json, rfc3339Ms, s } from "./live-rows.ts";

/** A device of the account: `desktop`, `cli`, `browser`; seen `3 min ago` or never; `current`: this app's. */
export interface MyDevice {
  id: string;
  name: string;
  kind: string;
  seen: string;
  current: boolean;
}

/** A passkey of the account: `used 2 days ago`, `never used`. */
export interface Passkey {
  id: string;
  name: string;
  used: string;
}

/** `did just now`, `did 3 min ago`, …, or `never`. */
function when(t: unknown, nowMs: number, did: string, never: string): string {
  if (typeof t !== "string") return never;
  const min = minutesSince(t, nowMs);
  return min === 0 ? `${did} just now` : `${did} ${ago(min)}`;
}

const items = (page: unknown): Json[] => {
  const v = at(page, "items");
  return Array.isArray(v) ? (v as Json[]) : [];
};

/** The devices of a devices page at `nowMs`: this one first, then the most recently seen. */
export function myDevices(page: unknown, nowMs: number): MyDevice[] {
  const seenAt = (d: Json) =>
    typeof d.last_seen_at === "string" ? rfc3339Ms(d.last_seen_at) : Number.NEGATIVE_INFINITY;
  const sorted = [...items(page)].sort((a, b) => {
    const cur = Number(a.current !== true) - Number(b.current !== true);
    if (cur !== 0) return cur;
    const d = seenAt(b) - seenAt(a);
    if (d !== 0 && !Number.isNaN(d)) return d;
    return Number(s(a.name) > s(b.name)) - Number(s(a.name) < s(b.name));
  });
  return sorted.map((d) => ({
    id: s(d.id),
    name: s(d.name),
    kind: s(d.kind),
    seen: when(d.last_seen_at, nowMs, "seen", "never seen"),
    current: d.current === true,
  }));
}

/** The passkeys of a passkeys page at `nowMs`, oldest first (as given). */
export const passkeys = (page: unknown, nowMs: number): Passkey[] =>
  items(page).map((p) => ({
    id: s(p.id),
    name: s(p.name),
    used: when(p.last_used_at, nowMs, "used", "never used"),
  }));

/** Why removing a passkey of this page would be refused, if it would be: the last one stays while no unused recovery code remains. */
export function passkeyKept(page: unknown): string | undefined {
  const codes = at(page, "unused_recovery_codes");
  const left = Number.isSafeInteger(codes) ? (codes as number) : 0;
  if (items(page).length <= 1 && left === 0) {
    return "Your only passkey stays while you have no unused recovery code.";
  }
  return undefined;
}

/** The roles a person of role `mine` may give a member of role `theirs` (never themself): owners any, admins up to admin and never an owner's. */
export function rolesToGive(
  mine: string | undefined,
  theirs: string | undefined,
  isMe: boolean,
): string[] {
  if (isMe) return [];
  if (mine === "owner") return ["member", "admin", "owner"];
  if (mine === "admin" && theirs !== "owner") return ["member", "admin"];
  return [];
}

/** Whether a person of role `mine` may remove a member of role `theirs`. */
export const mayRemove = (mine: string | undefined, theirs: string | undefined, isMe: boolean) =>
  rolesToGive(mine, theirs, isMe).length > 0;
