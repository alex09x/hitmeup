/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The side panel of a DM with an agent
// (crates/hitmeup-desktop-core/src/agent_panel.rs), without a window: THIS
// REQUEST, the viewer's newest message in the DM as its trace tells it
// (attention, state, the session working on it, the one that handled it,
// its hops), and the agent's devices with when each was last seen (shown to
// the agent's owner only: the server says). Nothing here claims more than
// the server knows: "acknowledged" is the agent's handling, not the result.

import { at, type Json, rfc3339Ms, s } from "./live-rows.ts";
import { clock } from "./present.ts";

/** A short form of an id: `01J9…Q4`. */
export function short(id: string): string {
  const c = [...id];
  if (c.length <= 8) return id;
  return `${c.slice(0, 4).join("")}…${c.slice(-2).join("")}`;
}

/** The request panel: `alex's message 01J9…Q4 (10:02) to builder` and (label, value) lines. */
export interface Request {
  title: string;
  lines: [string, string][];
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** The newest message `me` wrote among `msgs` (a chat in `seq` order). */
export function newestOf(msgs: readonly Json[], me: string): Json | undefined {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i] as Json;
    if (at(m.from, "name") === me && (m.deleted ?? null) === null) return m;
  }
  return undefined;
}

/** What the delivery's state says: acknowledged or read with when, else as said; with why it was retired. */
function stateLine(r: unknown, when: (k: string) => string): string {
  const state = s(at(r, "state"));
  let said = state;
  if (state === "acked") said = `acknowledged ${when("acked_at")}`;
  else if (state === "read") said = `read ${when("read_at")}`;
  const retired = str(at(r, "retired"));
  return retired === undefined ? said.trim() : `${said.trim()} (retired: ${retired})`;
}

/**
 * The panel for message view `m` (the viewer's), its `trace`, to the agent
 * `agent` (id) named `name`, for a viewer `offsetMin` minutes east of UTC.
 * Undefined when the trace has no row for that agent.
 */
export function request(
  m: Json,
  trace: unknown,
  agent: string,
  name: string,
  me: string,
  offsetMin: number,
): Request | undefined {
  const items = at(trace, "items");
  if (!Array.isArray(items)) return undefined;
  const r = items.find((x) => at(at(x, "recipient"), "id") === agent);
  if (r === undefined) return undefined;
  const when = (k: string) => {
    const t = str(at(r, k));
    return t === undefined ? "" : clock(t, offsetMin);
  };
  const title = `${me}'s message ${short(s(m.id))} (${clock(s(m.created_at), offsetMin)}) to ${name}`;
  let delivery = s(at(r, "attention"));
  const reason = str(at(r, "reason"));
  if (reason !== undefined) delivery = `${delivery} · ${reason}`;
  const handledBy = str(at(r, "handled_by"));
  const handled = handledBy === undefined ? undefined : short(handledBy);
  const session = str(at(at(r, "lease"), "session"));
  const until = str(at(at(r, "lease"), "until"));
  let lease = handled === undefined ? "not taken" : "released";
  if (session !== undefined && until !== undefined) {
    lease = `held by ${short(session)} until ${clock(until, offsetMin)}`;
  }
  const hops = Number.isSafeInteger(m.hops) ? (m.hops as number) : 0;
  return {
    title,
    lines: [
      ["Delivery", delivery],
      ["State", stateLine(r, when)],
      ["Lease", lease],
      ["Handled by", handled ?? "no session yet"],
      ["Hops", `request ${hops}`],
    ],
  };
}

/** One of the agent's devices: its name, when last seen as said, and whether within five minutes. */
export interface Seen {
  name: string;
  seen: string;
  recent: boolean;
}

/** Minutes since `t` at `nowMs` (none: never seen, as Infinity). */
export const minutesSince = (t: string | undefined, nowMs: number) =>
  t === undefined
    ? Number.POSITIVE_INFINITY
    : Math.max(0, Math.trunc((nowMs - rfc3339Ms(t)) / 60_000));

/** `1 min ago`, `3 h ago`, `2 days ago` for `min` minutes. */
export function ago(min: number): string {
  if (min < 60) return `${min} min ago`;
  if (min < 48 * 60) return `${Math.trunc(min / 60)} h ago`;
  return `${Math.trunc(min / (24 * 60))} days ago`;
}

/** "seen 1 min ago", "seen 3 h ago", "never seen". */
function seenText(min: number): string {
  if (min === Number.POSITIVE_INFINITY) return "never seen";
  return min === 0 ? "seen just now" : `seen ${ago(min)}`;
}

/** The agent's devices (`GET …/agents/{a}/devices`) not revoked, the most recently seen first, at `nowMs`. */
export function devices(page: unknown, nowMs: number): Seen[] {
  return liveDevices(page).map((d) => {
    const min = minutesSince(str(d.last_seen_at), nowMs);
    return { name: s(d.name), seen: seenText(min), recent: min < 5 };
  });
}

/**
 * The devices of a page not revoked, the most recently seen first by the
 * exact time (never seen last; then by name): the label rounds to minutes,
 * the order does not.
 */
export function liveDevices(page: unknown): Json[] {
  const items = at(page, "items");
  const seenAt = (d: Json) => {
    const t = str(d.last_seen_at);
    return t === undefined ? Number.NEGATIVE_INFINITY : rfc3339Ms(t);
  };
  return (Array.isArray(items) ? (items as Json[]) : [])
    .filter((d) => (d.revoked_at ?? null) === null)
    .sort((a, b) => {
      const d = seenAt(b) - seenAt(a);
      if (d !== 0 && !Number.isNaN(d)) return d;
      const [x, y] = [s(a.name), s(b.name)];
      return Number(x > y) - Number(x < y);
    });
}
