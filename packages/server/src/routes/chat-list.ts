/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `GET /v1/projects/{p}/chats`: the caller's chats, for a sidebar
// (hitmeup-server routes/chat_list.rs).
// - Which: `#all`, the groups the caller holds a seat in (not as a sponsor),
//   and the DMs it takes part in, each still readable by the one read ACL.
//   An auditor's right to read other chats does not list them.
// - Each with its newest message the caller may see now, as metadata and a
//   one-line safe preview; an A2A request's text is never previewed.
// - `for_you`: the caller's open wake deliveries in it, counted up to
//   FOR_YOU_MAX; `for_you_more` says there are more.
// - Newest activity first; chats with nothing visible after, by `ref`.

import { ApiError, preview } from "@hitmeup/proto";
import { A2A_SELECTORS } from "@hitmeup/store/src/project/a2a-task-states.ts";
import {
  dmThreadsOf,
  lastVisible,
  openWakesIn,
  seatsOf,
  unreadIn,
} from "@hitmeup/store/src/project/chat-list.ts";
import { group } from "@hitmeup/store/src/project/groups.ts";
import { dmParticipants } from "@hitmeup/store/src/project/message-reads.ts";
import { principal } from "@hitmeup/store/src/project/principals.ts";
import { shown } from "@hitmeup/store/src/project/remote-names.ts";
import type { Context } from "hono";
import { type Chat, canRead, chatBy } from "../messaging/chat.ts";
import { checkPost, readFloor } from "../messaging/rights.ts";
import type { InProject } from "../projects.ts";
import { rfc3339 } from "../secret.ts";
import type { AppState } from "../state.ts";
import { mayPin } from "./changes.ts";
import { inProjectAs } from "./reading.ts";

type Json = Record<string, unknown>;

/** The most open wake deliveries counted per chat. */
export const FOR_YOU_MAX = 100;

function who(ip: InProject, id: string): Json {
  const p = principal(ip.db, id);
  const s = p === null ? null : shown(ip.db, p);
  return { id, name: s?.name ?? null, address: s?.address ?? null, kind: p?.kind ?? null };
}

/** The newest message of `c` the caller may see, as shown in the list. */
function last(ip: InProject, c: Chat, floor: number): Json | null {
  const m = lastVisible(ip.db, { kind: c.kind, id: c.id }, floor);
  // The full rule once more, for this one message.
  if (m === null || !canRead(ip, c, m)) return null;
  const text = m.selectors === A2A_SELECTORS ? "" : (m.body ?? "");
  return {
    id: m.id,
    seq: m.seq,
    at: rfc3339(m.created_at),
    from: who(ip, m.sender_id),
    preview: preview(text),
  };
}

/** Whether the caller may post in `c`: a 403 refusal is no, anything else an error. */
function mayPost(ip: InProject, c: Chat): boolean {
  try {
    checkPost(ip, c);
    return true;
  } catch (e) {
    if (e instanceof ApiError && e.httpStatus === 403) return false;
    throw e;
  }
}

function item(ip: InProject, c: Chat): Json {
  const floor = readFloor(ip, c);
  const ref = { kind: c.kind, id: c.id };
  const open = openWakesIn(ip.db, ip.me.id, ref, floor, FOR_YOU_MAX);
  const unread = unreadIn(ip.db, ip.me.id, ref, floor, FOR_YOU_MAX);
  const post = mayPost(ip, c);
  const v: Json = {
    kind: c.kind,
    id: c.id,
    name: c.name,
    ref: c.kind === "dm" ? c.id : `#${c.name}`,
    read_scope: { floor, read: true, post },
    my_role: c.my_role,
    may_post: post,
    may_pin: mayPin(ip, c),
    last: last(ip, c, floor),
    unread: Math.min(unread, FOR_YOU_MAX),
    unread_more: unread > FOR_YOU_MAX,
    for_you: Math.min(open, FOR_YOU_MAX),
    for_you_more: open > FOR_YOU_MAX,
  };
  if (c.kind === "dm") {
    // A remote member as shown, and `address`: what reaches it by name, null when nothing does.
    v.with = c.members
      .filter((p) => p.id !== ip.me.id)
      .map((p) => {
        const s = shown(ip.db, p);
        return { id: p.id, name: s.name, address: s.address, kind: p.kind };
      });
    // `with` shows only current members: `peers` is every other participant, removed ones too.
    v.peers = (dmParticipants(ip.db, c.id) ?? []).filter((id) => id !== ip.me.id);
  }
  return v;
}

const lastSeq = (v: Json) => {
  const l = v.last as Json | null;
  return typeof l?.seq === "number" ? l.seq : -1;
};

/** `GET /v1/projects/{p}/chats`. */
export function list(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  const chats = [chatBy(ip, "group", ip.project.id)];
  for (const s of seatsOf(ip.db, ip.me.id)) {
    const g = group(ip.db, s.group_id);
    if (s.seat.role !== "sponsor" && g !== null && g.archived_at === null)
      chats.push(chatBy(ip, "group", s.group_id));
  }
  for (const id of dmThreadsOf(ip.db, ip.me.id)) chats.push(chatBy(ip, "dm", id));
  const items = chats.filter((x) => canRead(ip, x, null)).map((x) => item(ip, x));
  // Newest activity first (seq orders a project's messages).
  items.sort((a, b) => {
    const d = lastSeq(b) - lastSeq(a);
    if (d !== 0) return d;
    const [ra, rb] = [String(a.ref), String(b.ref)];
    if (ra === rb) return 0;
    return ra < rb ? -1 : 1;
  });
  return c.json({ items });
}
