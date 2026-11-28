/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Turning event logs into stream frames for one subscriber (hitmeup-server
// messaging/stream.rs). The cursor is a map of project id to seq, opaque to
// clients (base64url JSON, keys sorted). Every frame carries the cursor
// after its event, so a client can resume exactly after the last frame it
// handled.

import { ApiError, canonicalJson } from "@hitmeup/proto";
import { eventsAfter, firstEventSeq, lastEventSeq } from "@hitmeup/store/src/project/events.ts";
import { principalJoinedSeq } from "@hitmeup/store/src/project/principals.ts";
import { type Actor, actorProjects, resolveActorMember } from "../actor.ts";
import { invalid } from "../errors.ts";
import type { AppState } from "../state.ts";
import { frame as workFrame } from "../work/core.ts";
import {
  availableFrame,
  changeFrame,
  deliveryFrame,
  directoryFrame,
  type Frame,
  messageFrame,
  type Subs,
} from "./stream-frames.ts";

/** Per-project positions. */
export type Cursor = Record<string, number>;

/** Events read per project per poll; a full page means "poll again". */
export const PAGE = 100;

/** The event kinds a stream turns into frames. */
const KINDS = new Set([
  "message.created",
  "delivery.updated",
  "delivery.available",
  "message.edited",
  "message.deleted",
  "message.pinned",
  "message.updated",
  "group.directory",
  "work.updated",
]);

export const encode = (c: Cursor) => Buffer.from(canonicalJson(c)).toString("base64url");

/** Decode a client cursor. */
export function decode(s: string): Cursor {
  const bad = () => invalid("`cursor` is not a cursor this server issued.");
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw bad();
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
  } catch {
    throw bad();
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw bad();
  const out: Cursor = {};
  for (const [k, n] of Object.entries(v)) {
    if (!Number.isSafeInteger(n)) throw bad();
    out[k] = n as number;
  }
  return out;
}

const expired = () =>
  new ApiError("stream.cursor_expired", "The cursor is older than the retained events.").withHint(
    "Refetch the chats, then subscribe without a cursor.",
  );

/** The projects to read for `subs`: subscribed ones, plus every membership when the inbox is subscribed. */
function followed(st: AppState, who: Actor, subs: Subs): string[] {
  const out = new Set(subs.projects);
  for (const k of subs.chats) out.add(k.split("\n")[0] ?? "");
  if (subs.inbox) for (const p of actorProjects(st, who)) out.add(p);
  return [...out].sort();
}

/**
 * Pin the start position of every followed project that has none yet, at
 * its current end. Called while handling a subscribe, BEFORE the ack, so an
 * event committed right after the ack is never skipped.
 */
export function pinStarts(st: AppState, who: Actor, subs: Subs, cursor: Cursor): void {
  for (const pid of followed(st, who, subs)) {
    if (pid in cursor) continue;
    const ip = resolveActorMember(st, who, pid);
    if (ip !== null) cursor[pid] = lastEventSeq(ip.db);
  }
}

/** One event that may become a frame; rendered (and its ACL checked) only at handoff. */
export interface Planned {
  project_id: string;
  /** The cursor after this event. */
  cursor: string;
  kind: string;
  object_id: string;
  payload: string;
}

/**
 * Read new events for the subscriber: the candidates to render and send, in
 * order, and whether some project has more. A project followed for the first
 * time here starts at the principal's `joined_seq`. Projects the caller no
 * longer belongs to are dropped silently.
 */
export function poll(
  st: AppState,
  who: Actor,
  subs: Subs,
  cursor: Cursor,
): { planned: Planned[]; more: boolean } {
  const planned: Planned[] = [];
  let more = false;
  for (const pid of followed(st, who, subs)) {
    const ip = resolveActorMember(st, who, pid);
    if (ip === null) continue;
    const at = cursor[pid];
    if (at !== undefined && at + 1 < firstEventSeq(ip.db)) throw expired();
    cursor[pid] = at ?? principalJoinedSeq(ip.db, ip.me.id);
    const events = eventsAfter(ip.db, cursor[pid] ?? 0, PAGE);
    if (events.length === PAGE) more = true;
    for (const ev of events) {
      cursor[pid] = ev.seq;
      if (KINDS.has(ev.kind)) {
        planned.push({
          project_id: pid,
          cursor: encode(cursor),
          kind: ev.kind,
          object_id: ev.object_id,
          payload: ev.payload,
        });
      }
    }
  }
  return { planned, more };
}

/**
 * The frame for `p` as of NOW (current membership, `can_read`, retirement and
 * message state), or null when the subscriber may not see it. At most one
 * frame per event.
 */
export function render(
  st: AppState,
  who: Actor,
  subs: Subs,
  p: Planned,
  now: number,
): Record<string, unknown> | null {
  const ip = resolveActorMember(st, who, p.project_id);
  if (ip === null) return null;
  let frame: Frame = null;
  if (p.kind === "message.created") frame = messageFrame(ip, subs, p.object_id, now);
  else if (p.kind === "delivery.updated") frame = deliveryFrame(ip, subs, p.payload);
  else if (p.kind === "delivery.available") frame = availableFrame(ip, subs, p.payload, now);
  else if (p.kind === "group.directory") frame = directoryFrame(ip, subs, p.object_id);
  else if (p.kind === "work.updated") frame = workFrame(ip, subs, p.payload);
  else if (p.kind.startsWith("message."))
    frame = changeFrame(ip, subs, p.kind, p.object_id, p.payload);
  if (frame === null) return null;
  const [type, data, notice] = frame;
  const f: Record<string, unknown> = { cursor: p.cursor, type, project_id: p.project_id, data };
  if (notice !== null) f.notice = notice;
  return f;
}
