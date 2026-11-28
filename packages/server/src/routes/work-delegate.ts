/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Delegating a Ticket to a linked project (hitmeup-server
// routes/work_delegate.rs). An admin of the project:
// - `GET /v1/projects/{p}/delegations`: what it offered and was offered;
// - `PUT …/delegations/maps/{peer}/{name}` `{repo, chat}`: where a peer's
//   offers under mapping `name` go here;
// - `POST …/delegations` `{ticket, if_rev, peer, mapping, base, id?}`: offer;
// - `POST …/delegations/{peer}/{id}/admit` `{generation, if_rev, profile, single?}`;
// - `POST …/delegations/cancel` and `…/return` `{ticket, if_rev, note?}`.

import { ApiError, delegation, ENVELOPE_BYTES, ulid, work } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { activeLinkBy, type Link } from "@hitmeup/store/src/project/links.ts";
import type { Post } from "@hitmeup/store/src/project/work.ts";
import { workRequests } from "@hitmeup/store/src/project/work.ts";
import {
  workInbound,
  workOutbound,
  workPeerDelegation,
  workSetPeerMapping,
} from "@hitmeup/store/src/project/work-delegate.ts";
import { workAdmitDelegation } from "@hitmeup/store/src/project/work-delegate-inbound.ts";
import {
  workDelegationCancel,
  workDelegationReturn,
  workOffer,
  workOfferAgain,
} from "@hitmeup/store/src/project/work-delegate-outbound.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { groupChat } from "../messaging/chat.ts";
import { type InProject, isAdmin } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import { by, line, request, rule, seen, ticket, tickets } from "../work/core.ts";
import { data } from "../work/delegation.ts";
import { inProjectAs } from "./reading.ts";

/** The largest body a peer is sent. */
const MAX_BODY = ENVELOPE_BYTES;

/** A ULID as its canonical text. */
const canonical = (s: string) => /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(s);

function admin(ip: InProject): void {
  if (ip.me.kind !== "human" || !isAdmin(ip.me)) throw ApiError.scopeForbidden();
}

function link(ip: InProject, peer: string): Link {
  const l = activeLinkBy(ip.db, peer);
  if (l === null) throw ApiError.addressNotFound("the active peer link");
  return l;
}

/** `PUT /v1/projects/{p}/delegations/maps/{peer}/{name}`. */
export async function setMapping(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, z.strictObject({ repo: z.string(), chat: z.string() }));
  const name = c.req.param("name") ?? "";
  if (!delegation.mapping(name))
    throw invalid("Use a mapping name of lowercase letters, digits and hyphens.");
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  admin(ip);
  const l = link(ip, c.req.param("peer") ?? "");
  const chat = groupChat(ip, req.chat);
  workSetPeerMapping(ip.db, l.id, name, req.repo, chat.id, by(ip, now));
  return c.json({ peer: l.alias, mapping: name, repo: req.repo, group: chat.name });
}

/** `GET /v1/projects/{p}/delegations`. */
export async function list(c: Context, st: AppState): Promise<Response> {
  const ip = inProjectAs(c, st);
  const items: Record<string, unknown>[] = [];
  for (const r0 of workRequests(ip.db, [])) {
    const s = seen(ip, r0);
    if (s === null) continue;
    const [r, chat] = s;
    const d = workInbound(ip.db, r.id);
    if (d !== null) items.push(data(ip.db, d));
    for (const t of tickets(ip, r, chat)) {
      const o = workOutbound(ip.db, t.id);
      if (o !== null)
        items.push({ ...data(ip.db, o), ticket: work.ticketName(t.code, t.n), if_rev: t.rev });
    }
  }
  return c.json({ items });
}

const OfferReq = z.strictObject({
  ticket: z.string(),
  if_rev: z.number().int(),
  peer: z.string(),
  mapping: z.string(),
  base: z.string(),
  id: z.string().nullish(),
});

/** `POST /v1/projects/{p}/delegations`. */
export async function offer(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, OfferReq);
  if (!delegation.mapping(req.mapping) || !delegation.sha(req.base)) {
    throw invalid("Give a mapping name and the expected base commit SHA.");
  }
  const id = req.id ?? ulid();
  if (!canonical(id)) throw invalid("The delegation id must be canonical.");
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  admin(ip);
  const l = link(ip, req.peer);
  const name = work.parseTicketName(req.ticket);
  if (name === undefined) throw invalid("Give a Ticket name.");
  const [t, , chat] = ticket(ip, name.code, name.n);
  const asked = by(ip, now);
  const again = workOfferAgain(ip.db, t, l.id, id, req.if_rev, req.mapping, req.base, asked);
  if (again !== null) return c.json(data(ip.db, again));
  const criteria = JSON.parse(t.criteria) as delegation.Criterion[];
  if (
    t.title.includes("\0") ||
    t.text.includes("\0") ||
    criteria.some((x) => x.text.includes("\0"))
  ) {
    throw invalid("The delegation brief cannot contain NUL.");
  }
  const brief = JSON.stringify({
    title: t.title,
    text: t.text,
    criteria: criteria.map((x) => ({ id: x.id, text: x.text })),
    feedback: null,
    previous: null,
  });
  const post = line(
    ip,
    chat,
    t.thread_id,
    `${t.code}#${t.n}: Delegated to ${l.alias}.`,
    st.msgLimits,
    now,
  );
  const d = workOffer(
    ip.db,
    t.id,
    {
      id,
      link: l.id,
      mapping: req.mapping,
      base: req.base,
      brief,
      revision: req.if_rev,
      max_wire_bytes: MAX_BODY,
    },
    asked,
    post,
  );
  notify(st.hub, ip.project.id);
  return c.json(data(ip.db, d));
}

const AdmitReq = z.strictObject({
  generation: z.number().int(),
  if_rev: z.number().int(),
  profile: z.string(),
  single: z.boolean().default(false),
});

/** `POST /v1/projects/{p}/delegations/{peer}/{id}/admit`. */
export async function admit(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, AdmitReq);
  const now = stNow(st);
  const limits = st.msgLimits;
  const ip = inProjectAs(c, st);
  admin(ip);
  const l = link(ip, c.req.param("peer") ?? "");
  const d0 = workPeerDelegation(ip.db, l.id, c.req.param("id") ?? "");
  if (d0 === null) throw ApiError.addressNotFound("delegation");
  const newId = ulid();
  let child: Post | null = null;
  let post: Post | null = null;
  try {
    const [r, chat] = request(ip, d0.request_id ?? "");
    if (req.single) {
      const body = `${r.code}#${r.next_ticket}: Ready. Delegated work from ${l.alias}.`;
      child = line(ip, chat, null, body, limits, now);
    }
    const body = `${r.code}: Admitted delegation from ${l.alias} with local profile ${req.profile}.`;
    post = line(ip, chat, r.thread_id, body, limits, now);
  } catch (e) {
    if (!(e instanceof ApiError && e.code === "address.not_found")) throw e;
  }
  let d: ReturnType<typeof workAdmitDelegation>;
  try {
    d = workAdmitDelegation(
      ip.db,
      {
        link: l.id,
        id: d0.id,
        generation: req.generation,
        if_rev: req.if_rev,
        profile: req.profile,
        single: child === null ? null : { id: newId, root: child },
      },
      by(ip, now),
      post,
    );
  } catch (e) {
    if (post === null && (isKind(e, "forbidden") || isKind(e, "stale")))
      throw ApiError.addressNotFound("delegation");
    throw e;
  }
  notify(st.hub, ip.project.id);
  if (d.state === "refused") throw rule(d.peer_reason ?? "This offer was refused.");
  return c.json(data(ip.db, d));
}

const MoveReq = z.strictObject({
  ticket: z.string(),
  if_rev: z.number().int(),
  note: z.string().nullish(),
});

async function moveTicket(c: Context, st: AppState, sendBack: boolean): Promise<Response> {
  const req = await jsonBody(c, MoveReq);
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  admin(ip);
  const name = work.parseTicketName(req.ticket);
  if (name === undefined) throw invalid("Give a Ticket name.");
  const [t, , chat] = ticket(ip, name.code, name.n);
  let note: string | null = null;
  if (sendBack) {
    note = (req.note ?? "").trim();
    if (!delegation.note(note)) throw invalid("Give a note of up to 500 characters without NUL.");
  }
  const said = sendBack
    ? "Delegation returned for a fix."
    : "Delegation cancelled. The Ticket is Ready.";
  const post = line(ip, chat, t.thread_id, `${t.code}#${t.n}: ${said}`, st.msgLimits, now);
  let result: Record<string, unknown>;
  if (note !== null) {
    result = data(
      ip.db,
      workDelegationReturn(ip.db, t.id, req.if_rev, note, MAX_BODY, by(ip, now), post),
    );
  } else {
    workDelegationCancel(ip.db, t.id, req.if_rev, by(ip, now), post);
    result = { ticket: req.ticket, state: "ready" };
  }
  notify(st.hub, ip.project.id);
  return c.json(result);
}

/** `POST /v1/projects/{p}/delegations/cancel`. */
export const cancel = (c: Context, st: AppState) => moveTicket(c, st, false);

/** `POST /v1/projects/{p}/delegations/return`. */
export const returnToPeer = (c: Context, st: AppState) => moveTicket(c, st, true);
