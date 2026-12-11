/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead agent's Runs (no Rust counterpart), modelled on the Shape Runs:
// - `POST /v1/projects/{p}/lead-runs/claim`: the session of a runner with the
//   coordinator role takes the oldest lead Run whose Ticket waits for the
//   lead; the reply is the hand-off built from the store;
// - `POST …/lead-runs/{id}/renew` `{fence}` and `…/end`
//   `{fence, key, decision | failed}`: one decision, read strictly, or a failure;
// - `POST …/requests/{r}/tickets/{n}/lead/answer` `{option, text?, if_rev?}`:
//   a person answers the lead's open question.

import { ApiError, lead, oneLine, SHAPE_BYTES } from "@hitmeup/proto";
import { isKind, StoreError } from "@hitmeup/store";
import { workLeadAnswer } from "@hitmeup/store/src/project/lead-answer.ts";
import { workLeadEnd } from "@hitmeup/store/src/project/lead-decide.ts";
import {
  workLeadClaim,
  workLeadClaimAgain,
  workLeadPending,
  workLeadRenew,
  workLeadRun,
} from "@hitmeup/store/src/project/lead-runs.ts";
import { PROJECT_PAUSED_WHY, projectPause } from "@hitmeup/store/src/project/pause.ts";
import { workRequest, workTicketById } from "@hitmeup/store/src/project/work.ts";
import { ROLE } from "@hitmeup/store/src/project/work-shape.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import type { InProject } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import { bounded, by, cut, seen, ticket } from "../work/core.ts";
import { expireLeads } from "../work/lead-expire.ts";
import { leadHandoff } from "../work/lead-handoff.ts";
import { leadView } from "../work/lead-view.ts";
import { maintain } from "../work/queue.ts";
import { rulesBlock } from "../work/rules.ts";
import { runLimit } from "../work/run-limit.ts";
import { post } from "../work/shape.ts";
import { idle } from "../work/source.ts";
import { inProjectAs } from "./reading.ts";
import { receipt } from "./work-run-input.ts";
import { whole } from "./work-tickets.ts";

function session(ip: InProject): string {
  if (ip.me.kind !== "agent" || ip.session_id === null) throw ApiError.scopeForbidden();
  return ip.session_id;
}

/** The longest report kept with a lead Run (characters). */
const REPORT_MAX = 8000;

function handoff(ip: InProject, snap: Parameters<typeof leadHandoff>[1], now: number) {
  return { ...runLimit(ip, "planner"), ...leadHandoff(ip, snap, now), ...rulesBlock(ip.db) };
}

/** `POST /v1/projects/{p}/lead-runs/claim`. */
export async function claim(c: Context, st: AppState): Promise<Response> {
  const replayOnly = c.req.query("replay_only") === "true";
  const req = await jsonBody(c, lead.ClaimBody);
  const wire: Record<string, unknown> = {
    key: req.key,
    machine: req.machine ?? null,
    allowed: req.allowed,
  };
  if (req.provider !== undefined && req.provider !== null) wire.provider = req.provider;
  if (req.contained) wire.contained = true;
  const digest = receipt(req.key, wire);
  const machine =
    req.machine === undefined || req.machine === null
      ? null
      : bounded(req.machine, 64, "machine", false);
  const ip = inProjectAs(c, st);
  const now = stNow(st);
  const sess = session(ip);
  if (!ip.me.roles.includes(ROLE)) throw ApiError.scopeForbidden();
  const asked = by(ip, now);
  const before = workLeadClaimAgain(ip.db, asked, sess, req.key, digest);
  if (before !== null) return c.json(handoff(ip, before, now));
  if (replayOnly) return c.json({ run: null });
  if (projectPause(ip.db) !== null) return c.json({ run: null, why: PROJECT_PAUSED_WHY });
  if (maintain(ip.project.id, "expire lead runs", () => expireLeads(ip.db, now)) !== 0) {
    notify(st.hub, ip.project.id);
  }
  for (const open of workLeadPending(ip.db)) {
    const t = workTicketById(ip.db, open.ticket_id);
    const r = t === null ? null : workRequest(ip.db, t.request_id);
    if (r === null || seen(ip, r) === null) continue;
    try {
      const made = workLeadClaim(ip.db, open.id, asked, { key: req.key, digest, session: sess });
      if (made !== null) {
        notify(st.hub, ip.project.id);
        return c.json(handoff(ip, made, now));
      }
    } catch (e) {
      // Moved meanwhile: the next one.
      if (isKind(e, "stale") || isKind(e, "run_gone")) continue;
      throw e;
    }
  }
  idle(ip, sess, "lead", machine, req.provider ?? null);
  return c.json({ run: null });
}

/** `POST /v1/projects/{p}/lead-runs/{id}/renew`. */
export async function renew(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, lead.RenewBody);
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const until = workLeadRenew(
    ip.db,
    (c.req.param("id") ?? "").toUpperCase(),
    req.fence,
    by(ip, now),
    session(ip),
  );
  return c.json(lead.RenewView.parse({ lease_until: until }));
}

/** `POST /v1/projects/{p}/lead-runs/{id}/end`. */
export async function end(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, lead.EndBody, SHAPE_BYTES + st.msgLimits.envelopeBytes);
  const report = req.report?.trim() ?? "";
  const wire: Record<string, unknown> = {
    fence: req.fence,
    key: req.key,
    decision: req.decision ?? null,
    failed: req.failed ?? null,
  };
  if (report !== "") wire.report = cut(report, REPORT_MAX);
  const digest = receipt(req.key, wire);
  const limits = st.msgLimits;
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const id = (c.req.param("id") ?? "").toUpperCase();
  const run = workLeadRun(ip.db, id);
  if (run === null || run.agent_id !== ip.me.id) throw new StoreError({ kind: "run_gone" });
  const t = workTicketById(ip.db, run.ticket_id);
  const r = t === null ? null : workRequest(ip.db, t.request_id);
  if (t === null || r === null) throw new StoreError({ kind: "run_gone" });
  // The Ticket changed since the claim (its revision is the fence): the lead decided on an old Ticket.
  if (run.state === "claimed" && t.rev !== run.fence) throw new StoreError({ kind: "run_gone" });
  const found = seen(ip, r);
  if (found === null) throw new StoreError({ kind: "run_gone" });
  const line = post(ip, r, found[1], "", limits, now);
  const ended = workLeadEnd(
    ip.db,
    id,
    {
      fence: req.fence,
      key: req.key,
      digest,
      session: session(ip),
      decision: req.decision ?? null,
      failed:
        req.failed === undefined || req.failed === null ? null : cut(oneLine(req.failed), 300),
    },
    by(ip, now),
    { post: line, body_chars: limits.bodyChars },
  );
  notify(st.hub, ip.project.id);
  const name = (x: { code: string; n: number }) => `${x.code}#${x.n}`;
  return c.json({
    run: { id: ended.run.id, state: ended.run.state, round: ended.run.round },
    ticket: {
      name: name(ended.ticket),
      state: ended.ticket.state,
      waits: ended.ticket.waits,
      rev: ended.ticket.rev,
    },
    created: ended.created.map(name),
    lead: leadView(ip.db, ended.ticket.id),
  });
}

const Answer = lead.AnswerBody.extend({ if_rev: z.number().int().optional() });

/** `POST /v1/projects/{p}/requests/{r}/tickets/{n}/lead/answer`. */
export async function answer(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Answer);
  const limits = st.msgLimits;
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  if (ip.me.kind !== "human") throw ApiError.scopeForbidden();
  const n = c.req.param("n") ?? "";
  if (!/^\d+$/.test(n)) throw ApiError.addressNotFound(`ticket ${n}`);
  const [t, r, chat] = ticket(ip, c.req.param("r") ?? "", Number(n));
  const line = post(ip, r, chat, "", limits, now);
  workLeadAnswer(
    ip.db,
    t.id,
    req.if_rev ?? t.rev,
    { option: req.option, text: req.text ?? null },
    by(ip, now),
    { post: line, body_chars: limits.bodyChars },
  );
  notify(st.hub, ip.project.id);
  return c.json(whole(ip, r.id, t.n));
}
