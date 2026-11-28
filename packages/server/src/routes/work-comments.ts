/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Comments on board items (hitmeup-server routes/work_comments.rs): a
// return with comments, settling a comment thread, retiring an owed batch,
// and the comment state an item's page includes. Each change needs an
// Idempotency-Key.

import { Draft, work as proto, RETURN_BYTES } from "@hitmeup/proto";
import type { Kind } from "@hitmeup/store/src/project/work-comment-fields.ts";
import {
  workCommentRetire,
  workCommentReturn,
  workCommentSettle,
} from "@hitmeup/store/src/project/work-comment-writes.ts";
import { workComments } from "@hitmeup/store/src/project/work-comments.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { type IdemKey, idemKey } from "../idem.ts";
import type { Chat } from "../messaging/chat.ts";
import type { InProject } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import { bounded, by, line, NOTE_MAX, request, ticket } from "../work/core.ts";
import { inProject } from "./projects.ts";

type Json = Record<string, unknown>;

interface Target {
  kind: Kind;
  id: string;
  name: string;
  thread: string;
  chat: Chat;
}

/** The item of the path: a Ticket when it names one, else the Request. */
function target(c: Context, ip: InProject): Target {
  const n = c.req.param("n");
  const r = c.req.param("r") ?? "";
  if (n !== undefined) {
    if (!/^[+-]?\d+$/.test(n)) throw invalid("Give a Ticket number.");
    const [t, , chat] = ticket(ip, r, Number(n));
    return {
      kind: "ticket",
      id: t.id,
      name: proto.ticketName(t.code, Number(n)),
      thread: t.thread_id,
      chat,
    };
  }
  const [req, chat] = request(ip, r);
  return { kind: "request", id: req.id, name: req.code, thread: req.thread_id, chat };
}

function required(headers: Headers, v: unknown): IdemKey {
  const k = idemKey(headers, v);
  if (k === null) throw invalid("This action needs an Idempotency-Key.");
  return k;
}

const Return = z.strictObject({
  if_rev: z.number().int(),
  note: z.string().default(""),
  comments: z.array(Draft),
});
const Settle = z.strictObject({ if_rev: z.number().int() });

/** `POST …/comment-return`: return the item with comments. */
export async function returnWithComments(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Return, RETURN_BYTES);
  const key = required(c.req.raw.headers, req);
  const ip = inProject(c, st);
  const t = target(c, ip);
  const now = stNow(st);
  const note =
    req.note.trim() === "" && req.comments.length > 0
      ? `Address ${req.comments.length} comments.`
      : bounded(req.note, NOTE_MAX, "note", false);
  const body = `${t.name}: returned with ${req.comments.length} comments. ${note}`;
  const post = line(ip, t.chat, t.thread, body, st.msgLimits, now);
  const value = workCommentReturn(
    ip.db,
    t.kind,
    t.id,
    { key: key.key, digest: key.digest },
    { rev: req.if_rev, note, drafts: req.comments, max_line: st.msgLimits.bodyChars },
    by(ip, now),
    post,
  );
  notify(st.hub, ip.project.id);
  return c.json(value);
}

/** `POST …/comments/{thread}/settle`. */
export async function settle(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Settle);
  const key = required(c.req.raw.headers, req);
  const ip = inProject(c, st);
  const t = target(c, ip);
  const now = stNow(st);
  const post = line(ip, t.chat, t.thread, `${t.name}: comment thread settled.`, st.msgLimits, now);
  const value = workCommentSettle(
    ip.db,
    t.kind,
    t.id,
    c.req.param("thread") ?? "",
    req.if_rev,
    { key: key.key, digest: key.digest },
    by(ip, now),
    post,
  );
  notify(st.hub, ip.project.id);
  return c.json(value);
}

/** `POST …/requests/{r}/comment-retire`: a person retires an owed comment batch. */
export async function retire(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Settle);
  const key = required(c.req.raw.headers, req);
  const ip = inProject(c, st);
  const t = target(c, ip);
  const now = stNow(st);
  const body = `${t.name}: owed comment batch retired by a person.`;
  const post = line(ip, t.chat, t.thread, body, st.msgLimits, now);
  const value = workCommentRetire(
    ip.db,
    t.id,
    req.if_rev,
    { key: key.key, digest: key.digest },
    by(ip, now),
    post,
  );
  notify(st.hub, ip.project.id);
  return c.json(value);
}

/** The comment state of item `id` of `kind`, added to its page `v`. */
export function include(ip: InProject, kind: Kind, id: string, v: Json): void {
  Object.assign(v, workComments(ip.db, kind, id));
  const shape = (v.shape ?? {}) as Json;
  const actions = (v.actions ?? {}) as Json;
  const fits =
    kind === "request"
      ? v.state === "shaping" &&
        (shape.status === "draft" || v.comment_can_retry === true) &&
        (typeof shape.returns === "number" ? shape.returns : 0) < 3 &&
        v.cancel_pending !== true
      : actions.return_local === true;
  v.comment_can_return = v.comments_local === true && v.may_post === true && fits;
  const human = v.may_post === true;
  v.comment_can_retry = human && v.comment_can_retry === true;
  v.comment_can_settle = human && v.comment_can_settle === true;
  v.comment_can_retire = human && v.comment_can_retire === true;
  if (v.comment_blocked === true && kind === "ticket") v.actions = { ...actions, accept: false };
}
