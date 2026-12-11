/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Requests on the board (hitmeup-server routes/work_requests.rs):
// - `POST /v1/projects/{p}/requests`: write one (anyone who may post in its
//   group; an `Idempotency-Key` makes a repeat safe);
// - `GET /v1/projects/{p}/requests[?state=a,b]`, `GET …/requests/{r}`;
// - `PUT …/requests/{r}/spec`: write its spec (a person or the coordinator);
// - `POST …/requests/{r}/move`: move it, as the table allows.
// `{r}` is the Request's code or its id. A change names the revision it was
// decided on (`if_rev`): an older one changes nothing (`work.stale`).

import { ApiError, work as proto, SPEC_MAX, ulid } from "@hitmeup/proto";
import { StoreError } from "@hitmeup/store";
import { replayed } from "@hitmeup/store/src/project/membership.ts";
import type { Post, Request } from "@hitmeup/store/src/project/work.ts";
import {
  workLog,
  workRequest,
  workRequests,
  workTickets,
} from "@hitmeup/store/src/project/work.ts";
import {
  workMoveRequest,
  workNewRequest,
  workSetSpec,
} from "@hitmeup/store/src/project/work-requests.ts";
import { workShapeRunActivity } from "@hitmeup/store/src/project/work-run-activity.ts";
import { workShapeRunUsage } from "@hitmeup/store/src/project/work-run-usage.ts";
import { workHasCoordinator, workShape } from "@hitmeup/store/src/project/work-shape.ts";
import { workItemSources } from "@hitmeup/store/src/project/work-sources.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { internal, invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { idemKey, opRecord, reply } from "../idem.ts";
import { canRead, groupChat } from "../messaging/chat.ts";
import { checkPost, readFloor } from "../messaging/rights.ts";
import type { InProject } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import { requestThread } from "../work/ask-view.ts";
import * as work from "../work/core.ts";
import { roundView } from "../work/round-view.ts";
import { splitRequest } from "../work/split.ts";
import { logView, requestView, shapeView, sourceShown, ticketView, title } from "../work/view.ts";
import { inProjectAs } from "./reading.ts";
import { include } from "./work-comments.ts";

type Json = Record<string, unknown>;

/** Whether the caller may post in `chat` now. */
function mayPost(ip: InProject, chat: Parameters<typeof checkPost>[1]): boolean {
  try {
    checkPost(ip, chat);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the caller may move `r` to cancelled now, by the rule the move route
 * applies: the rights table for the caller, a person, and no cancel pending.
 */
function mayCancel(ip: InProject, r: Request, posts: boolean): boolean {
  if (!posts || r.cancel_pending) return false;
  const from = proto.RequestState.safeParse(r.state);
  if (!from.success) return false;
  return proto.requestMove(from.data, "cancelled", work.mover(ip)) === undefined;
}

/** A code for a new Request: the one asked for, or one from the title that no Request has yet. */
export function codeFor(ip: InProject, asked: string | null, t: string): string {
  if (asked !== null) {
    const c = asked.trim().toLowerCase();
    if (!proto.validCode(c))
      throw invalid("`code` is 2 to 12 characters of a-z and 0-9, a letter first.");
    return c;
  }
  const base = proto.codeFrom(t);
  let code = base;
  for (let n = 2; n < 1000; n++) {
    if (workRequest(ip.db, code) === null) break;
    const tail = String(n);
    code = `${base.slice(0, Math.min(base.length, 12 - tail.length))}${tail}`;
  }
  return code;
}

/** The Request as it is now, with its Tickets and its journal. */
export function whole(ip: InProject, key: string): Json {
  const [r, chat] = work.request(ip, key);
  const v = requestView(ip.db, r, chat, work.person(ip));
  v.may_post = ip.me.kind === "human" && mayPost(ip, chat);
  v.may_cancel = mayCancel(ip, r, v.may_post === true);
  const shape = shapeView(workShape(ip.db, r.id));
  v.shape = shape === null ? null : { ...shape, ...roundView(ip.db, r.id) };
  // Each plan Run with what its agent did, as a Ticket's Runs show it.
  v.shape_runs = workItemSources(ip.db, r.id).map((s) => {
    const run = sourceShown(s);
    const a = workShapeRunActivity(ip.db, s.id, 200);
    if (a.total > 0 || a.source !== null)
      run.activity = { source: a.source, entries: a.entries, total: a.total };
    run.usage = workShapeRunUsage(ip.db, s.id);
    return run;
  });
  v.thread = requestThread(ip.db, r.id);
  v.coordinator = (r.state === "inbox" || r.state === "shaping") && workHasCoordinator(ip.db, r);
  const floor = readFloor(ip, chat);
  v.tickets = work.tickets(ip, r, chat).map((t) => ticketView(ip.db, t, floor));
  v.log = logView(ip.db, workLog(ip.db, r.id));
  include(ip, "request", r.id, v);
  return v;
}

const NewReq = z.object({
  /** The group its thread is in: `#dev`. */
  chat: z.string(),
  title: z.string(),
  text: z.string().default(""),
  /** Its short name; made from the title when not given. */
  code: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
});

/** `POST /v1/projects/{p}/requests`. */
export async function create(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, NewReq);
  // A long or many-line title is split first. The key is of the body as sent.
  const [t, text] = splitRequest(req.title, req.text);
  const key = idemKey(c.req.raw.headers, req);
  const ip = inProjectAs(c, st);
  const now = stNow(st);
  if (!req.chat.startsWith("#")) throw invalid("`chat` is a group: `#name`.");
  const chat = groupChat(ip, req.chat);
  if (!canRead(ip, chat, null)) throw ApiError.addressNotFound(req.chat);
  const endpoint = `POST /v1/projects/${ip.project.id}/requests`;
  const op = key === null ? null : opRecord(key, ip.me.id, endpoint, 201, "", now);
  // A repeat of a create that was done: answered first, with the Request as it is now.
  const before = op === null ? null : replayed(ip.db, op, now);
  if (before !== null) return reply(200, JSON.stringify(whole(ip, before.response)));
  const code = codeFor(ip, req.code, t);
  const post = work.line(ip, chat, null, `Request ${code}: ${t}`, st.msgLimits, now);
  const res = workNewRequest(
    ip.db,
    { id: ulid(), code, title: t, text, chat_id: chat.id },
    work.by(ip, now),
    post,
    op,
  );
  // The one made by the first try, as it is now.
  const [status, made] = "done" in res ? [201, res.done.id] : [200, res.replayed.response];
  notify(st.hub, ip.project.id);
  return reply(status, JSON.stringify(whole(ip, made)));
}

/** `GET /v1/projects/{p}/requests?state=inbox,shaping`. */
export function list(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  const q = c.req.query("state");
  const asked = q === undefined ? [] : q.split(",");
  const bad = asked.find((s) => !proto.RequestState.safeParse(s).success);
  if (bad !== undefined) throw invalid(`\`${bad}\` is no state of a Request.`);
  const items = workRequests(ip.db, asked).flatMap((found) => {
    // Only what the caller may read; the rest is not there for it.
    const s = work.seen(ip, found);
    if (s === null) return [];
    const [r, chat] = s;
    const v = requestView(ip.db, r, chat, work.person(ip));
    v.tickets = work.tickets(ip, r, chat).map((t) => ({ n: t.n, state: t.state, waits: t.waits }));
    return [v];
  });
  return c.json({ items });
}

/** `GET /v1/projects/{p}/requests/{r}`. */
export const get = (c: Context, st: AppState): Response =>
  c.json(whole(inProjectAs(c, st), c.req.param("r") ?? ""));

const SpecReq = z.object({ spec: z.string(), if_rev: z.number().int() });

/** `PUT /v1/projects/{p}/requests/{r}/spec`. */
export async function spec(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, SpecReq);
  const text = work.bounded(req.spec, SPEC_MAX, "spec", false);
  const ip = inProjectAs(c, st);
  const now = stNow(st);
  const [r, chat] = work.request(ip, c.req.param("r") ?? "");
  work.shapes(ip);
  const body = `${r.code}: spec written (revision ${r.spec_rev + 1}).`;
  const post = work.line(ip, chat, r.thread_id, body, st.msgLimits, now);
  const after = workSetSpec(ip.db, r.id, req.if_rev, text, work.by(ip, now), post);
  notify(st.hub, ip.project.id);
  return c.json(whole(ip, after.id));
}

const MoveReq = z.object({
  to: z.string(),
  if_rev: z.number().int(),
  note: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
});

/** `POST /v1/projects/{p}/requests/{r}/move`. */
export async function moveTo(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, MoveReq);
  const to = proto.RequestState.safeParse(req.to);
  if (!to.success) throw invalid(`\`${req.to}\` is no state of a Request.`);
  const n = req.note === null ? "" : work.bounded(req.note, work.NOTE_MAX, "note", true);
  const note = n === "" ? null : n;
  const ip = inProjectAs(c, st);
  const now = stNow(st);
  const [r, chat] = work.request(ip, c.req.param("r") ?? "");
  // Decided on what the caller read: an older revision changes nothing.
  if (r.rev !== req.if_rev) throw new StoreError({ kind: "stale", rev: r.rev });
  const from = proto.RequestState.safeParse(r.state);
  if (!from.success) throw internal(`request state ${r.state}`);
  const why = proto.requestMove(from.data, to.data, work.mover(ip));
  if (why !== undefined) throw work.refused(why);
  const body = `${r.code}: ${title(r.state)} → ${title(to.data)}.${note === null ? "" : ` ${note}`}`;
  const post = work.line(ip, chat, r.thread_id, body, st.msgLimits, now);
  // A cancel ends the open Tickets too, each with a line in its own thread
  // (every one, also one the caller does not see).
  const tickets: [string, Post][] = [];
  if (to.data === "cancelled") {
    for (const t of workTickets(ip.db, r.id)) {
      const said = `${proto.ticketName(t.code, t.n)}: Cancelled. Its Request was cancelled.`;
      tickets.push([t.id, work.also(post, t.thread_id, said, st.msgLimits)]);
    }
  }
  const pending = `${r.code}: a cancel was asked. It waits for a Ticket that is in the Queue; the Request stays in ${title(r.state)} until that Ticket's result is known.`;
  const lines = {
    post,
    pending_body: work.cut(pending, st.msgLimits.bodyChars),
    tickets,
    body_chars: st.msgLimits.bodyChars,
  };
  const moved = workMoveRequest(ip.db, r.id, req.if_rev, to.data, note, work.by(ip, now), lines);
  notify(st.hub, ip.project.id);
  return c.json(whole(ip, moved.id));
}
