/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lines the server writes for an ask on its own: the first line of a
// Request that came in by an ask, and the line on a Ticket whose ask ended.
// They are written as a local person who may write in that group; when nobody
// may, there is no line and the change is made without one.

import { ApiError } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { type Post, workTicketById } from "@hitmeup/store/src/project/work.ts";
import type { Ask } from "@hitmeup/store/src/project/work-ask.ts";
import { workChainThread } from "@hitmeup/store/src/project/work-chain-lines.ts";
import type { Project } from "@hitmeup/store/src/server/projects.ts";
import { chatBy } from "../messaging/chat.ts";
import type { AppState } from "../state.ts";
import { line } from "../work/core.ts";
import { asAgent } from "../work/runs-view.ts";

/** A line `body` as `actor` into group `chatId` (in `thread`, or a new one); the words of the refusal when they may not write there now. */
export function lineOrWhy(
  st: AppState,
  project: Project,
  db: ProjectDb,
  actor: string,
  chatId: string,
  thread: string | null,
  body: string,
  now: number,
): Post | string {
  const ip = asAgent(project, db, actor);
  if (ip === null) return "The person who would write it may not write now.";
  try {
    return line(ip, chatBy(ip, "group", chatId), thread, body, st.msgLimits, now);
  } catch (e) {
    if (e instanceof ApiError) return e.message;
    throw e;
  }
}

/** A line `body` as `actor` into group `chatId` (in `thread`, or a new one); null when they may not write there now. */
export function lineAs(
  st: AppState,
  project: Project,
  db: ProjectDb,
  actor: string,
  chatId: string,
  thread: string | null,
  body: string,
  now: number,
): Post | null {
  const r = lineOrWhy(st, project, db, actor, chatId, thread, body, now);
  return typeof r === "string" ? null : r;
}

/**
 * A line in the thread of the Ticket that asked `a` (of the source Request, for
 * a chain ask), as the person who asked; null when they may not write there.
 * A group has no thread of its own: the line of a chain ask whose source is a
 * group goes into the thread of the group's first Request.
 */
export function askerLine(
  st: AppState,
  project: Project,
  db: ProjectDb,
  a: Ask,
  now: number,
): Post | null {
  if (a.ticket_id === null) {
    const r =
      a.source_kind !== null && a.source_id !== null
        ? workChainThread(db, a.source_kind, a.source_id)
        : null;
    if (r === null) return null;
    return lineAs(st, project, db, a.asker, r.chat_id, r.thread_id, "The ask ended.", now);
  }
  const t = workTicketById(db, a.ticket_id);
  if (t === null) return null;
  return lineAs(st, project, db, a.asker, t.chat_id, t.thread_id, "The ask ended.", now);
}
