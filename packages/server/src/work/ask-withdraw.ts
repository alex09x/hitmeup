/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The asking project takes its ask back: the Request it made here is
// cancelled with a note naming the asking project, as a person here would
// cancel it (the open Tickets end with it, each with a line in its thread).
// A Request that is already over, or already being cancelled, stays as it is,
// so the same word twice cancels once.

import { ApiError, work as proto } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { type Post, workRequest, workTickets } from "@hitmeup/store/src/project/work.ts";
import { workAskActorOn } from "@hitmeup/store/src/project/work-ask-target.ts";
import { workMoveRequest } from "@hitmeup/store/src/project/work-requests.ts";
import type { Project } from "@hitmeup/store/src/server/projects.ts";
import { lineAs } from "../fed/ask-line.ts";
import type { AppState } from "../state.ts";
import { also } from "./core.ts";
import { title } from "./view.ts";

const later = (what: string) =>
  new ApiError("server.internal", `Cannot cancel the Request now: ${what}.`).retryAfter(30);

/** Cancel Request `id` because its ask was withdrawn; whether it was changed. */
export function cancelWithdrawn(
  st: AppState,
  project: Project,
  db: ProjectDb,
  id: string,
  now: number,
  name: string,
): boolean {
  const r = workRequest(db, id);
  if (r === null || r.state === "done" || r.state === "cancelled" || r.cancel_pending) {
    return false;
  }
  const actor = workAskActorOn(db, r);
  if (actor === null) throw later("nobody may write in its group");
  const note = `withdrawn by project ${name}`;
  const body = `${r.code}: ${title(r.state)} → ${title("cancelled")}. ${note}`;
  const post = lineAs(st, project, db, actor, r.chat_id, r.thread_id, body, now);
  if (post === null) throw later("its group does not take the line");
  const tickets: [string, Post][] = workTickets(db, r.id).map((t) => [
    t.id,
    also(
      post,
      t.thread_id,
      `${proto.ticketName(t.code, t.n)}: Cancelled. Its Request was cancelled.`,
      st.msgLimits,
    ),
  ]);
  const lines = {
    post,
    pending_body: `${r.code}: a cancel was asked. It waits for a Ticket that is in the Queue; the Request stays in ${title(r.state)} until that Ticket's result is known.`,
    tickets,
    body_chars: st.msgLimits.bodyChars,
  };
  workMoveRequest(db, r.id, r.rev, "cancelled", note, { actor, role: null, now }, lines);
  return true;
}
