/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Best-effort board maintenance (hitmeup-server work/queue.rs): admitting
// accepted Tickets to the Queue, retiring entries that can no longer land,
// and handing a review to a person when no reviewer can take it.

import type { Limits } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import {
  queueAdmissions,
  queueAdmit,
  queueRetireUnavailable,
  queueUnavailable,
} from "@hitmeup/store/src/project/queue-intake.ts";
import { sweepEnds } from "@hitmeup/store/src/project/request-groups-end.ts";
import { startApprovedGroups } from "@hitmeup/store/src/project/request-groups-order.ts";
import { reviewRosterChanged } from "@hitmeup/store/src/project/review-roster.ts";
import type { Post, Ticket } from "@hitmeup/store/src/project/work.ts";
import { workTicketById } from "@hitmeup/store/src/project/work.ts";
import { workDispatchOpen } from "@hitmeup/store/src/project/work-dispatch.ts";
import { workRun } from "@hitmeup/store/src/project/work-runs.ts";
import type { Project } from "@hitmeup/store/src/server/projects.ts";
import { canRead, chatBy } from "../messaging/chat.ts";
import type { InProject } from "../projects.ts";
import { line } from "./core.ts";
import { asAgent } from "./runs-view.ts";

/** Best-effort maintenance never turns an earlier commit into an error: a failure counts as a change. */
export function maintain(project: string, task: string, f: () => number): number {
  try {
    return f();
  } catch (e) {
    console.warn(`board maintenance failed (${project}, ${task}):`, e);
    // An earlier item in the pass may already have committed.
    return 1;
  }
}

/** The "waiting its turn" line of `t` by `ip`, when it may write one. */
export function post(
  ip: InProject,
  t: Ticket,
  thread: string,
  limits: Limits,
  now: number,
): Post | null {
  try {
    const chat = chatBy(ip, "group", t.chat_id);
    if (!canRead(ip, chat, null)) return null;
    return line(ip, chat, thread, `${t.code}#${t.n}: Waiting its turn in the Queue.`, limits, now);
  } catch {
    return null;
  }
}

const lineOf = (
  project: Project,
  db: ProjectDb,
  agent: string,
  t: Ticket,
  limits: Limits,
  now: number,
) => {
  const ip = asAgent(project, db, agent);
  return ip === null ? null : post(ip, t, t.thread_id, limits, now);
};

/** Admit the accepted Tickets that may go to the Queue, and retire entries that can no longer land; how many changed. */
export function admit(project: Project, db: ProjectDb, limits: Limits, now: number): number {
  // An approved group starts: it is in work and has its branch.
  let n = startApprovedGroups(db);
  // A group whose Requests are all done goes on to its review (and to done after its merge).
  n += sweepEnds(db);
  for (const [entry, id, agent] of queueUnavailable(db)) {
    const t = workTicketById(db, id);
    if (t === null) continue;
    const by = { actor: agent, role: null, now };
    if (
      queueRetireUnavailable(
        db,
        entry,
        by,
        lineOf(project, db, agent, t, limits, now),
        limits.bodyChars,
      )
    )
      n += 1;
  }
  for (const [id, rev, agent] of queueAdmissions(db)) {
    const t = workTicketById(db, id);
    if (t === null) continue;
    const by = { actor: agent, role: null, now };
    if (queueAdmit(db, id, rev, by, lineOf(project, db, agent, t, limits, now), limits.bodyChars))
      n += 1;
  }
  return n;
}

/**
 * Hand each open review whose candidate no reviewer can take any more to a
 * person; the line is `actor`'s when it may write one, else the builder's.
 */
export function reviewRoster(
  project: Project,
  db: ProjectDb,
  limits: Limits,
  now: number,
  actor: InProject | null,
): number {
  let n = 0;
  for (const intent of workDispatchOpen(db)) {
    if (intent.purpose !== "review") continue;
    const t = workTicketById(db, intent.ticket_id);
    if (t === null || t.candidate_id === null) continue;
    const build = workRun(db, t.candidate_id);
    if (build === null) continue;
    let agent = build.agent_id;
    let p = actor === null ? null : post(actor, t, t.thread_id, limits, now);
    if (p !== null && actor !== null) agent = actor.me.id;
    else p = lineOf(project, db, agent, t, limits, now);
    if (
      reviewRosterChanged(
        db,
        t.id,
        intent.ticket_rev,
        { actor: agent, role: null, now },
        p,
        limits.bodyChars,
      )
    ) {
      n += 1;
    }
  }
  return n;
}
