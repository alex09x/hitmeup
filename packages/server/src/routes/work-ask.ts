/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The cross-project ask on the API (no Rust reference). A person who may edit
// a Ticket sends an ask from it to a linked project and takes it back; people
// with write access to their side's board post to the thread of the ask from
// the Ticket (asking side) and from the Request (asked side).
// - `POST …/requests/{r}/tickets/{n}/ask` `{project, title, text?, if_rev?,
//   idempotency_key?}`: send (the same key is the same ask);
// - `POST …/tickets/{n}/ask/withdraw` `{if_rev?}`;
// - `GET|POST …/tickets/{n}/ask/thread`, `GET|POST …/requests/{r}/thread`.

import { ApiError, ask as proto, ulid } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { activeLinkBy, type Link } from "@hitmeup/store/src/project/links.ts";
import { workAskById, workAskOrigin } from "@hitmeup/store/src/project/work-ask.ts";
import { workDecideAsk } from "@hitmeup/store/src/project/work-ask-decide.ts";
import { workSendAsk, workWithdrawAsk } from "@hitmeup/store/src/project/work-ask-send.ts";
import { workPostAsk } from "@hitmeup/store/src/project/work-ask-thread.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { idemKey } from "../idem.ts";
import type { Chat } from "../messaging/chat.ts";
import { checkPost } from "../messaging/rights.ts";
import type { InProject } from "../projects.ts";
import { hash } from "../secret.ts";
import { type AppState, now as stNow } from "../state.ts";
import { askOfTicket, askShown, messageShown, threadOf } from "../work/ask-view.ts";
import * as work from "../work/core.ts";
import { name as shownName } from "../work/view.ts";
import { inProjectAs } from "./reading.ts";
import { whole } from "./work-tickets.ts";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** An id of the shape of a ULID that the same key always gives: the same key is the same ask. */
export function askId(project: string, link: string, ticket: string, key: string): string {
  const bytes = hash(`ask\0${project}\0${link}\0${ticket}\0${key}`);
  let value = 0n;
  for (const b of bytes.slice(0, 16)) value = (value << 8n) | BigInt(b);
  let out = "";
  for (let i = 0; i < 26; i++) {
    out = ALPHABET[Number(value & 31n)] + out;
    value >>= 5n;
  }
  return out;
}

const notThere = () => ApiError.addressNotFound("the ask");

/** A store call, with `not_found` said as the API says it. */
function mapped<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (isKind(e, "not_found")) throw notThere();
    throw e;
  }
}

/** The Ticket number of the path. */
function number(c: Context): number {
  const n = c.req.param("n") ?? "";
  if (!/^[+-]?\d+$/.test(n)) throw invalid("Give a Ticket number.");
  return Number(n);
}

/** The active link to the project `which` names; any other project cannot be asked. */
function peerLink(ip: InProject, which: string): Link {
  const l = activeLinkBy(ip.db, which);
  if (l === null) throw ApiError.addressNotFound("the active peer link");
  return l;
}

const rev = z
  .number()
  .int()
  .nullish()
  .transform((v) => v ?? null);

const SendReq = proto.SendBody.extend({ if_rev: rev });
const WithdrawReq = proto.WithdrawBody.extend({ if_rev: rev });

/** `POST /v1/projects/{p}/requests/{r}/tickets/{n}/ask`. */
export async function send(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, SendReq);
  const header = idemKey(c.req.raw.headers, req)?.key ?? null;
  const ip = inProjectAs(c, st);
  const now = stNow(st);
  const [t, , chat] = work.ticket(ip, c.req.param("r") ?? "", number(c));
  // Whoever may edit the Ticket may ask from it.
  work.shapes(ip);
  const l = peerLink(ip, req.project);
  const key = req.idempotency_key ?? header;
  const id = key === null ? ulid() : askId(ip.project.id, l.id, t.id, key);
  const before = workAskById(ip.db, l.id, id);
  const body = `${t.code}#${t.n}: Asked ${l.alias}: ${work.cut(req.title, 200)}`;
  const post = work.line(ip, chat, t.thread_id, body, st.msgLimits, now);
  mapped(() =>
    workSendAsk(
      ip.db,
      t.id,
      {
        id,
        link: l.id,
        revision: req.if_rev ?? t.rev,
        title: req.title,
        text: req.text,
        previous: req.previous,
      },
      work.by(ip, now),
      post,
    ),
  );
  notify(st.hub, ip.project.id);
  const view = whole(ip, t.request_id, t.n);
  // The ask this key names, not the Ticket's current one: an older key may be retried
  // after a later ask was sent.
  const mine = workAskById(ip.db, l.id, id);
  if (mine !== null) view.ask = askShown(ip.db, mine);
  return c.json(view, before === null ? 201 : 200);
}

/** `POST /v1/projects/{p}/requests/{r}/tickets/{n}/ask/withdraw`. */
export async function withdraw(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, WithdrawReq);
  const ip = inProjectAs(c, st);
  const now = stNow(st);
  const [t, , chat] = work.ticket(ip, c.req.param("r") ?? "", number(c));
  work.shapes(ip);
  const post = work.line(
    ip,
    chat,
    t.thread_id,
    `${t.code}#${t.n}: Ask withdrawn.`,
    st.msgLimits,
    now,
  );
  mapped(() => workWithdrawAsk(ip.db, t.id, req.if_rev ?? t.rev, work.by(ip, now), post));
  notify(st.hub, ip.project.id);
  return c.json(whole(ip, t.request_id, t.n));
}

const DecideReq = proto.DecideBody.extend({ if_rev: rev });

/** `POST /v1/projects/{p}/requests/{r}/tickets/{n}/ask/decide`: accept B's answer, or order B to do the work. */
export async function decide(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, DecideReq);
  const ip = inProjectAs(c, st);
  const now = stNow(st);
  const [t, , chat] = work.ticket(ip, c.req.param("r") ?? "", number(c));
  work.shapes(ip);
  const said =
    req.decision === "accept" ? "Accepted the answer of the other project" : "Ordered the work";
  const post = work.line(ip, chat, t.thread_id, `${t.code}#${t.n}: ${said}.`, st.msgLimits, now);
  mapped(() =>
    workDecideAsk(ip.db, t.id, req.decision, req.if_rev ?? t.rev, work.by(ip, now), post),
  );
  notify(st.hub, ip.project.id);
  return c.json(whole(ip, t.request_id, t.n));
}

/** One more message of the thread of `ask` over `link`, from the caller's side. */
async function posted(
  c: Context,
  st: AppState,
  ip: InProject,
  chat: Chat,
  [link, ask]: readonly [string, string],
): Promise<Response> {
  const req = await jsonBody(c, proto.PostBody);
  const now = stNow(st);
  // Write access to this side's board: its group.
  checkPost(ip, chat);
  const m = mapped(() =>
    workPostAsk(
      ip.db,
      link,
      ask,
      {
        id: req.message ?? ulid(),
        author: shownName(ip.db, ip.me.id) ?? ip.me.name,
        author_project: ip.project.name,
        text: req.body,
      },
      work.by(ip, now),
    ),
  );
  notify(st.hub, ip.project.id);
  return c.json(messageShown(m), 201);
}

/** The Ticket the path names with the ask it holds or held last; not found when it asked none. */
function ticketAsk(c: Context, ip: InProject): [Chat, string, string] {
  const [t, , chat] = work.ticket(ip, c.req.param("r") ?? "", number(c));
  const a = askOfTicket(ip.db, t.id);
  if (a === null) throw notThere();
  return [chat, a.link_id, a.id];
}

/** The ask a Request came in by; not found when it came by none. */
function requestAsk(c: Context, ip: InProject): [Chat, string, string] {
  const [r, chat] = work.request(ip, c.req.param("r") ?? "");
  const o = workAskOrigin(ip.db, r.id);
  if (o === null) throw notThere();
  return [chat, o.link_id, o.ask_id];
}

/** `GET …/tickets/{n}/ask/thread`. */
export function ticketThread(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  const [, link, ask] = ticketAsk(c, ip);
  return c.json({ ask, messages: threadOf(ip.db, link, ask) });
}

/** `POST …/tickets/{n}/ask/thread`. */
export function postTicketThread(c: Context, st: AppState): Promise<Response> {
  const ip = inProjectAs(c, st);
  const [chat, link, ask] = ticketAsk(c, ip);
  return posted(c, st, ip, chat, [link, ask]);
}

/** `GET …/requests/{r}/thread`. */
export function requestThreadGet(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  const [, link, ask] = requestAsk(c, ip);
  return c.json({ ask, messages: threadOf(ip.db, link, ask) });
}

/** `POST …/requests/{r}/thread`. */
export function postRequestThread(c: Context, st: AppState): Promise<Response> {
  const ip = inProjectAs(c, st);
  const [chat, link, ask] = requestAsk(c, ip);
  return posted(c, st, ip, chat, [link, ask]);
}
