/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An agent's profile (crates/hitmeup-desktop-core/src/agent_profile.rs),
// without a window: from `GET …/agents/{a}` (any member) what it is and what
// it may do, and from `GET …/agents/{a}/devices` (its owner) its devices.
// Only its owner pauses or resumes it and revokes a device; anyone may
// message it.

import { ago, liveDevices, minutesSince, short } from "./agent-panel.ts";
import { at, type Json, s } from "./live-rows.ts";

/** The capabilities, as the board says them. */
const MAY: [string, string][] = [
  ["post", "Post in groups"],
  ["dm", "Direct messages"],
  ["broadcast", "Post to # all"],
  ["urgent", "Urgent messages"],
  ["invite", "Invite"],
];

/** An agent as shown. */
export interface Profile {
  id: string;
  name: string;
  /** `Builds and tests · owned by bob · member since 2 Nov`. */
  line: string;
  /** Each capability: (as said, granted). */
  may: [string, boolean][];
  roles: string[];
  paused: boolean;
  /** The viewer owns it (pauses it, sees and revokes its devices). */
  mine: boolean;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `2 Nov` of an RFC 3339 time (UTC). */
function day(t: string): string {
  const [, m, d] = (t.split("T")[0] ?? "").split("-");
  const month = Number(m);
  const date = Number(d);
  const digits = (x: string | undefined) => x !== undefined && /^\d+$/.test(x);
  if (!digits(m) || !digits(d) || month < 1 || month > 12) return "";
  return `${date} ${MONTHS[month - 1]}`;
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** Agent view `v`, seen by `me` (a username). */
export function profileOf(v: Json, me: string): Profile {
  const owner = at(v.owner, "name");
  const parts: string[] = [];
  const about = v.about;
  if (typeof about === "string" && about.trim() !== "") parts.push(about.trim());
  if (typeof owner === "string") parts.push(`owned by ${owner}`);
  const since = day(s(v.created_at));
  if (since !== "") parts.push(`member since ${since}`);
  const granted = strings(v.capabilities);
  return {
    id: s(v.id),
    name: s(v.name),
    line: parts.join(" · "),
    may: MAY.map(([c, said]) => [said, granted.includes(c)]),
    roles: strings(v.roles).map((r) => `%${r}`),
    paused: v.paused === true,
    mine: owner === me,
  };
}

/** One device as the owner sees it: `SHA256:9f2c…ab`, seen `1 min ago` or `never`. */
export interface Device {
  id: string;
  name: string;
  key: string;
  seen: string;
}

/** The devices of a devices page not revoked, the most recently seen first, at `nowMs`. */
export function profileDevices(page: unknown, nowMs: number): Device[] {
  return liveDevices(page).map((d) => {
    const t = d.last_seen_at;
    const min = minutesSince(typeof t === "string" ? t : undefined, nowMs);
    let seen = ago(min);
    if (min === Number.POSITIVE_INFINITY) seen = "never";
    else if (min === 0) seen = "just now";
    const fp = s(d.fingerprint);
    const colon = fp.indexOf(":");
    const key = colon < 0 ? short(fp) : `${fp.slice(0, colon)}:${short(fp.slice(colon + 1))}`;
    return { id: s(d.id), name: s(d.name), key, seen };
  });
}
