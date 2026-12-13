/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Runs, as a Runner uses them (hitmeup-server routes/work_runs.rs). Calls
// of the Runner's own agent session:
// - `POST /v1/projects/{p}/runs/claim`: take the oldest Ready Ticket this
//   Runner may take; the answer is the hand-off, or `"run": null`;
// - `POST …/runs/{id}/renew` `{fence}`: keep the claim;
// - `POST …/runs/{id}/withdraw` `{fence}`: give back an unstarted claim;
// - `GET …/runs/{id}`: a Run, for who may see its Ticket.
// The server never takes the word of what runs for its mode, its commands
// or its right: the commands are the profile's at the revision claimed, the
// ref is made here, and green is counted here.

import {
  ApiError,
  DEFAULT_LIMITS,
  REVIEW_ROUTING_BYTES,
  reviewSelection,
  ulid,
  work,
} from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { PROJECT_PAUSED_WHY, projectPause } from "@hitmeup/store/src/project/pause.ts";
import type { By } from "@hitmeup/store/src/project/work.ts";
import { workTicketById } from "@hitmeup/store/src/project/work.ts";
import { workDispatchSplit } from "@hitmeup/store/src/project/work-dispatch.ts";
import { workRenewRun } from "@hitmeup/store/src/project/work-run-end.ts";
import { workWithdrawRun } from "@hitmeup/store/src/project/work-run-withdraw.ts";
import {
  type Run,
  workClaim,
  workClaimAgain,
  workRun,
} from "@hitmeup/store/src/project/work-runs.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import { checkPost } from "../messaging/rights.ts";
import type { InProject } from "../projects.ts";
import { rfc3339 } from "../secret.ts";
import { type AppState, now as stNow } from "../state.ts";
import { cut, line, ticket } from "../work/core.ts";
import {
  buildFamily,
  buildReviewOrigin,
  handoff,
  reviewReadyAt,
  run as runView,
} from "../work/handoff.ts";
import { expireOverdue, gone, LEASE_MS, short } from "../work/runs-core.ts";
import { idle } from "../work/source.ts";
import { inProjectAs } from "./reading.ts";
import { ClaimReq, claimReceipt } from "./work-run-input.ts";

/** The caller as a Runner: an agent session. Each claim and mutation checks its own role. */
export function runner(ip: InProject, now: number): [string, By] {
  if (ip.me.kind !== "agent" || ip.session_id === null) {
    throw ApiError.scopeForbidden().withHint("A Runner is an agent session.");
  }
  return [ip.session_id, { actor: ip.me.id, role: null, now }];
}

/** The hand-off of `run` again, for a claim asked twice: only while its Ticket is there for the caller. */
function again(ip: InProject, run: Run, now: number) {
  const t = workTicketById(ip.db, run.ticket_id);
  if (t === null) throw gone();
  let chat: ReturnType<typeof ticket>[2];
  try {
    chat = ticket(ip, t.request_id, t.n)[2];
  } catch {
    throw gone();
  }
  checkPost(ip, chat);
  return handoff(ip, run, now);
}

/** `POST /v1/projects/{p}/runs/claim`. */
export async function claim(c: Context, st: AppState): Promise<Response> {
  const replayOnly = c.req.query("replay_only") === "true";
  const req = await jsonBody(c, ClaimReq, DEFAULT_LIMITS.envelopeBytes + REVIEW_ROUTING_BYTES);
  const digest = claimReceipt(req);
  const machine =
    req.machine === undefined || req.machine === null ? null : cut(req.machine.trim(), 64);
  const ip = inProjectAs(c, st);
  const limits = st.msgLimits;
  const now = stNow(st);
  const [session, by] = runner(ip, now);
  if (!ip.me.roles.some((r) => r === "builder" || r === "reviewer")) {
    throw ApiError.scopeForbidden().withHint("A claim needs the builder or reviewer role.");
  }
  // A lost answer: the Run this key made, for the device that made it, while it holds.
  const before = workClaimAgain(ip.db, by, session, { key: req.key, digest });
  if (before !== null) return c.json(again(ip, before, stNow(st)));
  if (replayOnly) return c.json({ run: null });
  if (projectPause(ip.db) !== null) return c.json({ run: null, why: PROJECT_PAUSED_WHY });
  // Claims that were not renewed give their Tickets back first.
  if (expireOverdue(ip.project, ip.db, limits, now) > 0) notify(st.hub, ip.project.id);
  let why: string | null = null;
  const { workable, held } = workDispatchSplit(ip.db);
  for (const { ticket_id, ticket_rev, purpose } of workable) {
    if (!ip.me.roles.includes(purpose === "review" ? "reviewer" : "builder")) continue;
    const t = workTicketById(ip.db, ticket_id);
    if (t === null) continue;
    // Only work the agent may see (its group, its history there).
    let found: ReturnType<typeof ticket>;
    try {
      found = ticket(ip, t.request_id, t.n);
    } catch {
      continue;
    }
    const [, r, chat] = found;
    const name = work.ticketName(t.code, t.n);
    // A review the machine cannot take for a weekly limit stays in Review: no Run is made to be refused.
    let catalogReview = false;
    if (
      purpose === "review" &&
      (req.review_routing !== undefined || Object.keys(req.held).length > 0)
    ) {
      const build = t.candidate_id === null ? null : workRun(ip.db, t.candidate_id);
      const family = build === null ? null : buildFamily(ip, build);
      // `*`: the review role as a whole waits, whatever family built it (or none is found).
      const own = family === null ? undefined : req.held[family.trim().toLowerCase()];
      let wait = own ?? req.held["*"];
      if (req.review_routing !== undefined && build !== null) {
        const origin = buildReviewOrigin(ip, build, reviewReadyAt(ip, build, ticket_rev));
        const selection = reviewSelection(req.review_routing, origin, now);
        wait = selection.why;
        catalogReview = selection.agents.length > 0;
      }
      if (wait !== undefined) {
        why ??= `${name}: the review waits for ${wait}`;
        continue;
      }
    }
    const runId = ulid();
    const on = machine === null ? "" : ` on ${machine}`;
    const step = purpose === "review" ? "Review" : "Ready → Running";
    const body = `${name}: ${step}, taken by @${ip.me.name}${on} (run ${short(runId)}).`;
    const post = line(ip, chat, t.thread_id, body, limits, now);
    try {
      const made = workClaim(
        ip.db,
        t.id,
        ticket_rev,
        {
          run_id: runId,
          key: req.key,
          digest,
          session_id: session,
          machine,
          provider: req.provider ?? null,
          allowed: req.allowed,
          contained: req.contained,
          catalog_review: catalogReview,
          lease_ms: LEASE_MS,
          body_chars: limits.bodyChars,
        },
        by,
        post,
      );
      if ("done" in made) {
        notify(st.hub, ip.project.id);
        return c.json(handoff(ip, made.done, stNow(st)));
      }
      const replayed = workRun(ip.db, made.replayed.response);
      if (replayed === null) throw gone();
      return c.json(again(ip, replayed, stNow(st)));
    } catch (e) {
      // Taken or moved meanwhile: the next one.
      if (isKind(e, "stale")) continue;
      if (isKind(e, "review_policy_unavailable")) {
        notify(st.hub, ip.project.id);
        why = `${name}: ${e.message}`;
        continue;
      }
      // Not for this Runner: said, and the next one is tried.
      if (isKind(e, "work_rule")) {
        why = `${r.code}#${t.n}: ${e.message}`;
        continue;
      }
      throw e;
    }
  }
  // Nothing else to say: a Ticket its group holds says so, if the agent may see it.
  if (why === null) {
    for (const h of held) {
      if (!ip.me.roles.includes(h.purpose === "review" ? "reviewer" : "builder")) continue;
      const t = workTicketById(ip.db, h.ticket_id);
      if (t === null) continue;
      try {
        ticket(ip, t.request_id, t.n);
      } catch {
        continue;
      }
      why = `${work.ticketName(t.code, t.n)}: ${h.why}`;
      break;
    }
  }
  // No count of what is open: it would tell of Tickets the agent may not see.
  idle(ip, session, "runner", machine, req.provider ?? null);
  return c.json({ run: null, why });
}

/** `POST /v1/projects/{p}/runs/{id}/renew`. */
export async function renew(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, z.object({ fence: z.number().int() }));
  const ip = inProjectAs(c, st);
  const [session, by] = runner(ip, stNow(st));
  const id = (c.req.param("id") ?? "").toUpperCase();
  let until: number;
  try {
    until = workRenewRun(ip.db, id, req.fence, session, LEASE_MS, by);
  } catch (e) {
    // A renewal can end the Run (its agent may not work here any more): the board changed then.
    if (isKind(e, "run_gone")) notify(st.hub, ip.project.id);
    throw e;
  }
  return c.json({ lease_until: rfc3339(until) });
}

/** `POST /v1/projects/{p}/runs/{id}/withdraw`. */
export async function withdraw(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, z.object({ fence: z.number().int() }));
  const ip = inProjectAs(c, st);
  const [session, by] = runner(ip, stNow(st));
  const id = (c.req.param("id") ?? "").toUpperCase();
  workWithdrawRun(ip.db, id, req.fence, session, by);
  notify(st.hub, ip.project.id);
  return c.body(null, 204);
}

/** `GET /v1/projects/{p}/runs/{id}`. */
export async function get(c: Context, st: AppState): Promise<Response> {
  const ip = inProjectAs(c, st);
  const id = (c.req.param("id") ?? "").toUpperCase();
  const missing = () => ApiError.addressNotFound(`run ${id}`);
  const r = workRun(ip.db, id);
  const t = r === null ? null : workTicketById(ip.db, r.ticket_id);
  if (r === null || t === null) throw missing();
  // For who may see its Ticket.
  try {
    ticket(ip, t.request_id, t.n);
  } catch {
    throw missing();
  }
  return c.json(runView(ip, r));
}
