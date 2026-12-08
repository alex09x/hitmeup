/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What an agent is told of an ask between projects (no Rust reference): in
// the asked project, where the Request came from and the thread; in the
// asking project, how the ask ended and the thread. Handoffs of Requests and
// Tickets without an ask get no `ask` key at all.

import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { type Ask, workAskOrigin, workAsks } from "@hitmeup/store/src/project/work-ask.ts";
import {
  type AskMessage,
  workAskThread,
  workAskThreadOfRequest,
} from "@hitmeup/store/src/project/work-ask-thread.ts";

type Json = Record<string, unknown>;

const message = (m: AskMessage): Json => ({
  position: m.position,
  author: m.author,
  author_project: m.author_project,
  text: m.text,
  id: m.id,
});

/** The JSON of an outcome's data, or an empty object when it is none or unreadable. */
function parsed(v: string | null): Json {
  if (v === null) return {};
  try {
    const x: unknown = JSON.parse(v);
    return x !== null && typeof x === "object" && !Array.isArray(x) ? (x as Json) : {};
  } catch {
    return {};
  }
}

/** What an agent of Request `request` (the planner, a builder, a reviewer) is told of its ask; null when it came by none. */
export function askOfRequest(db: ProjectDb, request: string): Json | null {
  const o = workAskOrigin(db, request);
  if (o === null) return null;
  return {
    direction: "in",
    origin: {
      project: o.origin_project,
      ticket: o.origin_ticket,
      title: o.origin_title,
      asked_by: o.asker,
    },
    thread: workAskThreadOfRequest(db, request).map(message),
  };
}

/**
 * What the next Run of Ticket `ticket` is told of its asks that ended (after
 * `since`, the start of the Run before it, when given): the newest one at the
 * top, the older ones in `earlier` (oldest first); null when none ended.
 */
export function askOfTicket(db: ProjectDb, ticket: string, since = 0): Json | null {
  const ended = workAsks(db, ticket)
    .filter((a) => a.outcome !== null && a.updated_at >= since)
    .reverse();
  const last = ended.pop();
  if (last === undefined) return null;
  const out = outgoing(db, last);
  if (ended.length > 0) out.earlier = ended.map((a) => outgoing(db, a));
  return out;
}

function outgoing(db: ProjectDb, a: Ask): Json {
  const data = parsed(a.outcome_data);
  const out: Json = {
    direction: "out",
    outcome: a.outcome,
    request: a.peer_request,
    title: a.title,
    thread: workAskThread(db, a.link_id, a.id).map(message),
  };
  if (Array.isArray(data.commits)) out.commits = data.commits;
  if (typeof data.note === "string") out.note = data.note;
  if (a.outcome === "answered" && typeof data.text === "string") out.answer = data.text;
  return out;
}
