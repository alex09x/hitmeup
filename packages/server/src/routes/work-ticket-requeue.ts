/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `POST /v1/projects/{p}/requests/{r}/tickets/{n}/requeue` (no Rust
// counterpart): a person puts an accepted Ticket that waits for the lead
// because of its group back in the Queue, without Review (store:
// queue-group-requeue.ts). Body `{if_rev}`; the answer is the Ticket.

import { work as proto } from "@hitmeup/proto";
import { StoreError } from "@hitmeup/store";
import { workRequeueTicket } from "@hitmeup/store/src/project/queue-group-requeue.ts";
import { workReviewAgain } from "@hitmeup/store/src/project/work-ticket-review.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import { type AppState, now as stNow } from "../state.ts";
import * as work from "../work/core.ts";
import { admit, maintain } from "../work/queue.ts";
import { inProjectAs } from "./reading.ts";
import { number, whole } from "./work-tickets.ts";

const RequeueReq = z.object({ if_rev: z.number().int() });

export async function requeue(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, RequeueReq);
  const n = number(c);
  const ip = inProjectAs(c, st);
  const now = stNow(st);
  const [t, r, chat] = work.ticket(ip, c.req.param("r") ?? "", n);
  if (t.rev !== req.if_rev) throw new StoreError({ kind: "stale", rev: t.rev });
  if (work.mover(ip) !== "person")
    throw work.refused("Only a person puts a Ticket back in the Queue.");
  const name = proto.ticketName(t.code, t.n);
  const post = work.line(
    ip,
    chat,
    t.thread_id,
    `${name}: back in the Queue without Review.`,
    st.msgLimits,
    now,
  );
  workRequeueTicket(ip.db, t.id, req.if_rev, work.by(ip, now), post);
  maintain(ip.project.id, "admit Queue", () => admit(ip.project, ip.db, st.msgLimits, now));
  notify(st.hub, ip.project.id);
  return c.json(whole(ip, r.id, n));
}

/** Ask for a fresh review of the current candidate. */
export async function reviewAgain(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, RequeueReq);
  const n = number(c);
  const ip = inProjectAs(c, st);
  const now = stNow(st);
  const [t, r, chat] = work.ticket(ip, c.req.param("r") ?? "", n);
  if (work.mover(ip) !== "person") throw work.refused("Only a person schedules another review.");
  const name = proto.ticketName(t.code, t.n);
  const post = work.line(ip, chat, t.thread_id, `${name}: review again.`, st.msgLimits, now);
  workReviewAgain(ip.db, t.id, req.if_rev, work.by(ip, now), post);
  notify(st.hub, ip.project.id);
  return c.json(whole(ip, r.id, n));
}
