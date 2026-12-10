/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The coordinator of the asking project answers the questions of the peer's
// planner (no Rust reference):
// - `POST /v1/projects/{p}/ask-jobs/claim`: the coordinator's session takes
//   the oldest question that waits; the answer is the hand-off (the question,
//   the Ticket, its Request and the whole thread) or `{job: null}`;
// - `POST …/ask-jobs/end` `{link, ask, message, fence, reply | failed}`: the
//   reply goes into the thread as a message of this project.

import { ApiError, oneLine, RULES_MISSING_MAX, ulid } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import {
  type ClaimedAskJob,
  workAskJobClaim,
  workAskJobEnd,
  workAskJobRenew,
} from "@hitmeup/store/src/project/work-ask-job.ts";
import { JOB_LEASE_MS } from "@hitmeup/store/src/project/work-ask-job-state.ts";
import { ROLE } from "@hitmeup/store/src/project/work-shape.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import type { InProject } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import { by, cut } from "../work/core.ts";
import { rulesBlock } from "../work/rules.ts";
import { runLimit } from "../work/run-limit.ts";
import { name as shownName } from "../work/view.ts";
import { inProjectAs } from "./reading.ts";

type Json = Record<string, unknown>;

function session(ip: InProject): string {
  if (ip.me.kind !== "agent" || ip.session_id === null) throw ApiError.scopeForbidden();
  return ip.session_id;
}

const message = (m: ClaimedAskJob["thread"][number]): Json => ({
  position: m.position,
  author: m.author,
  author_project: m.author_project,
  text: m.text,
  id: m.id,
});

/** What the coordinator is told: the question, the Ticket, the Request it belongs to, the thread and the rules of the project. */
export function handoff(ip: InProject, c: ClaimedAskJob, now: number): Json {
  const { job, question, ask, ticket, request, thread } = c;
  return {
    ...runLimit(ip, "planner"),
    job: {
      link: job.link_id,
      ask: job.ask_id,
      message: job.message_id,
      fence: job.fence,
      lease_ms: JOB_LEASE_MS,
      lease_remaining_ms: Math.max(job.lease_until - now, 0),
    },
    question: message(question),
    ticket: {
      name: `${ticket.code}#${ticket.n}`,
      title: ticket.title,
      text: ticket.text,
      criteria: JSON.parse(ticket.criteria) as unknown,
    },
    request: {
      name: request.code,
      code: request.code,
      title: request.title,
      text: request.text,
      spec: request.spec,
    },
    ask: { title: ask.title, text: ask.text, peer_request: ask.peer_request },
    thread: thread.map(message),
    ...rulesBlock(ip.db),
  };
}

/** `POST /v1/projects/{p}/ask-jobs/claim`. */
export async function claim(c: Context, st: AppState): Promise<Response> {
  const ip = inProjectAs(c, st);
  session(ip);
  if (!ip.me.roles.includes(ROLE)) throw ApiError.scopeForbidden();
  const now = stNow(st);
  const made = workAskJobClaim(ip.db, ip.me.id, now);
  return c.json(made === null ? { job: null } : handoff(ip, made, now));
}

const Renew = z.object({
  link: z.string(),
  ask: z.string(),
  message: z.string(),
  fence: z.number().int(),
});

/** `POST /v1/projects/{p}/ask-jobs/renew`: the coordinator still works; the claim holds for another lease. */
export async function renew(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Renew);
  const ip = inProjectAs(c, st);
  session(ip);
  if (!ip.me.roles.includes(ROLE)) throw ApiError.scopeForbidden();
  try {
    const until = workAskJobRenew(
      ip.db,
      req.link,
      req.ask,
      req.message,
      req.fence,
      ip.me.id,
      stNow(st),
    );
    return c.json({ lease_ms: JOB_LEASE_MS, lease_until: until });
  } catch (e) {
    if (isKind(e, "run_gone")) throw ApiError.addressNotFound("the ask job");
    throw e;
  }
}

const End = z.object({
  link: z.string(),
  ask: z.string(),
  message: z.string(),
  fence: z.number().int(),
  reply: z.string().nullish(),
  failed: z.string().nullish(),
  /** The knowledge-base entries of the rules the machine could not fetch, each with its reason: kept whole. */
  rules_missing: z
    .string()
    .refine((t) => [...t].length <= RULES_MISSING_MAX, {
      error: `The note on missing knowledge-base entries is up to ${RULES_MISSING_MAX} characters.`,
    })
    .nullish(),
});

/** `POST /v1/projects/{p}/ask-jobs/end`. */
export async function end(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, End);
  const hasReply = req.reply !== undefined && req.reply !== null;
  if (hasReply === (req.failed !== undefined && req.failed !== null))
    throw invalid("Give one of reply or failed.");
  if (hasReply && (req.reply ?? "").trim() === "") throw invalid("The reply needs words.");
  const ip = inProjectAs(c, st);
  session(ip);
  if (!ip.me.roles.includes(ROLE)) throw ApiError.scopeForbidden();
  const now = stNow(st);
  const rulesMissing = (req.rules_missing ?? "").trim() || null;
  const done =
    req.reply !== undefined && req.reply !== null
      ? {
          kind: "reply" as const,
          // The same reply again is the same message.
          id: ulid(),
          text: cut(req.reply.trim(), st.msgLimits.bodyChars),
          author: shownName(ip.db, ip.me.id) ?? ip.me.name,
          project: ip.project.name,
          rulesMissing,
        }
      : {
          kind: "failed" as const,
          why: cut(oneLine(req.failed ?? "The job failed."), 300),
          rulesMissing,
        };
  try {
    const job = workAskJobEnd(
      ip.db,
      req.link,
      req.ask,
      req.message,
      req.fence,
      ip.me.id,
      done,
      by(ip, now),
    );
    notify(st.hub, ip.project.id);
    return c.json({ status: job.status });
  } catch (e) {
    if (isKind(e, "run_gone")) throw ApiError.addressNotFound("the ask job");
    throw e;
  }
}
