/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Shaping a Request, shared by its routes (hitmeup-server work/shape.rs):
// the shape as a Request's view shows it, a question as its thread line,
// and the expiry of planning Runs that were not renewed.

import { ApiError, type Limits, type shape } from "@hitmeup/proto";
import { StoreError } from "@hitmeup/store";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import type { Post, Request } from "@hitmeup/store/src/project/work.ts";
import { workRequest } from "@hitmeup/store/src/project/work.ts";
import {
  workPlanReviewExpire,
  workPlanReviewOverdue,
} from "@hitmeup/store/src/project/work-plan-review.ts";
import { workShapeOverdue } from "@hitmeup/store/src/project/work-shape-attempts.ts";
import { workShapeExpire } from "@hitmeup/store/src/project/work-shape-outcome.ts";
import {
  workQuestionRoundRecheck,
  workQuestionRoundsStranded,
} from "@hitmeup/store/src/project/work-shape-qsweep.ts";
import type { Project } from "@hitmeup/store/src/server/projects.ts";
import { type Chat, chatBy } from "../messaging/chat.ts";
import type { InProject } from "../projects.ts";
import { cut, line } from "./core.ts";
import { asAgent } from "./runs-view.ts";

/** Question `n` of a round as its thread line, at most `max` characters. */
export function questionText(code: string, n: number, q: shape.Question, max: number): string {
  let text = `${code}: Question ${n}. ${q.text}`;
  q.options.forEach((opt, i) => {
    text += `\n${n}${String.fromCharCode(97 + i)}: ${opt}${i + 1 === q.recommended ? " (recommended)" : ""}`;
  });
  if ([...text].length <= max) return text;
  const more = ` See request show ${code} for the full round.`;
  const room = max - [...more].length;
  if (room <= 0) return cut(`request show ${code}`, max);
  return cut(text, room) + more;
}

/** The questions of a round as one message of an ask thread. */
export function threadQuestions(qs: readonly shape.Question[]): string {
  return qs
    .map((q, i) => {
      let text = `${i + 1}. ${q.text}`;
      q.options.forEach((opt, j) => {
        text += `\n   ${String.fromCharCode(97 + j)}) ${opt}${j + 1 === q.recommended ? " (recommended)" : ""}`;
      });
      return text;
    })
    .join("\n");
}

/** A line in Request `r`'s thread. */
export const post = (
  ip: InProject,
  r: Request,
  chat: Chat,
  body: string,
  limits: Limits,
  now: number,
): Post => line(ip, chat, r.thread_id, body, limits, now);

const denied = new Set(["scope.forbidden", "scope.owner_lacks_rights"]);

/** A line in `r`'s thread, or null when its group is gone or the caller may not post there. */
export function optionalPost(ip: InProject, r: Request, limits: Limits, now: number): Post | null {
  let chat: Chat;
  try {
    chat = chatBy(ip, "group", r.chat_id);
  } catch (e) {
    if (e instanceof ApiError && e.code === "address.not_found") return null;
    throw e;
  }
  try {
    return post(ip, r, chat, "", limits, now);
  } catch (e) {
    if (e instanceof ApiError && denied.has(e.code)) return null;
    throw e;
  }
}

/** Retire the planning Runs whose claim was not renewed. How many. */
export function expire(project: Project, db: ProjectDb, limits: Limits, now: number): number {
  let n = 0;
  for (const run of workShapeOverdue(db, now)) {
    const r = workRequest(db, run.request_id);
    if (r === null) throw new StoreError({ kind: "not_found" });
    const ip = asAgent(project, db, run.agent_id);
    const p = ip === null ? null : optionalPost(ip, r, limits, now);
    if (workShapeExpire(db, run.id, p, limits.bodyChars)) n += 1;
  }
  return n;
}

/** Expire the plan reviews whose lease was not renewed; their drafts wait for a review again, or for a person. How many. */
export function expirePlanReviews(
  project: Project,
  db: ProjectDb,
  limits: Limits,
  now: number,
): number {
  let n = 0;
  for (const run of workPlanReviewOverdue(db, now)) {
    // A question review that expires says so in the Request's thread: the round goes to a person.
    let p: Post | null = null;
    if (run.input === "questions") {
      const r = workRequest(db, run.request_id);
      const ip = r === null || run.agent_id === null ? null : asAgent(project, db, run.agent_id);
      p = r === null || ip === null ? null : optionalPost(ip, r, limits, now);
    }
    if (workPlanReviewExpire(db, run.id, p === null ? null : { post: p, max: limits.bodyChars }))
      n += 1;
  }
  // A round that waits for a claim when its last independent reviewer is gone goes to a person.
  for (const { request_id: id, agent_id: agent } of workQuestionRoundsStranded(db)) {
    const r = workRequest(db, id);
    const ip = r === null ? null : asAgent(project, db, agent);
    const p = r === null || ip === null ? null : optionalPost(ip, r, limits, now);
    if (workQuestionRoundRecheck(db, id, p === null ? null : { post: p, max: limits.bodyChars }))
      n += 1;
  }
  return n;
}
