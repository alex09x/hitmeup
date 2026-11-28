/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A delegation as the board shows it (hitmeup-server work/delegation.rs):
// its summary, what a Runner or a planner gets of it, and the passive line
// its refusal writes as the local sender of the offer.

import { delegation, type Limits, oneLine } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import type { Post, Request, Ticket } from "@hitmeup/store/src/project/work.ts";
import { workRequest, workTicketById } from "@hitmeup/store/src/project/work.ts";
import {
  type Delegation,
  workInbound,
  workOutbound,
  workOutboundDelegation,
} from "@hitmeup/store/src/project/work-delegate.ts";
import { workPeerPart } from "@hitmeup/store/src/project/work-delegate-parts.ts";
import type { Project } from "@hitmeup/store/src/server/projects.ts";
import { chatBy } from "../messaging/chat.ts";
import { cut, line } from "./core.ts";
import { asAgent } from "./runs-view.ts";
import { delegationSummary, peer } from "./view.ts";

type Json = Record<string, unknown>;

const parse = (v: string | null): Json | null => (v === null ? null : (JSON.parse(v) as Json));
const field = (v: Json | null, k: string) => v?.[k] ?? null;

/** The passive line of a refused offer, as its local sender; null when that sender cannot post now. */
export function refusalPost(
  project: Project,
  db: ProjectDb,
  [link, id, generation]: readonly [string, string, number],
  why: string,
  limits: Limits,
  now: number,
): Post | null {
  try {
    const d = workOutboundDelegation(db, link, id);
    if (d === null || d.generation !== generation || d.local_ticket === null) return null;
    const t = workTicketById(db, d.local_ticket);
    if (t === null) return null;
    const actor = asAgent(project, db, d.actor);
    if (actor === null) return null;
    const chat = chatBy(actor, "group", t.chat_id);
    const said = cut(oneLine(why), delegation.NOTE_MAX);
    const body = `${t.code}#${t.n}: Refused by ${peer(db, d)}: ${said} The Ticket is Ready here.`;
    return line(actor, chat, t.thread_id, body, limits, now);
  } catch {
    return null;
  }
}

export function data(db: ProjectDb, d: Delegation): Json {
  const v = delegationSummary(db, d);
  const r = d.request_id === null ? null : workRequest(db, d.request_id);
  if (r !== null) Object.assign(v, { request: r.code, request_rev: r.rev });
  const t =
    d.direction === "out" && d.local_ticket !== null ? workTicketById(db, d.local_ticket) : null;
  if (t !== null) v.if_rev = t.rev;
  return v;
}

/** What a Runner of `t` gets of a delegation it works under. */
export function runData(db: ProjectDb, r: Request, t: Ticket): Json | null {
  const d = workInbound(db, r.id);
  if (d !== null) {
    const brief = parse(d.brief);
    const out: Json = {
      direction: "in",
      id: d.id,
      generation: d.generation,
      expected_base: d.expected_base,
      previous: field(brief, "previous"),
      feedback: field(brief, "feedback"),
      peer: peer(db, d),
    };
    const p = workPeerPart(db, t.id);
    if (p !== null) {
      out.part = { number: p.ordinal, total: p.total };
      if (p.previous !== null) out.previous = { head: p.previous[0], ref: p.previous[1] };
    }
    return out;
  }
  const o = workOutbound(db, t.id);
  if (o !== null && (o.state === "returned" || o.state === "accepted")) {
    return {
      direction: "out",
      id: o.id,
      generation: o.generation,
      expected_base: o.expected_base,
      return: parse(o.artifact),
      peer: peer(db, o),
    };
  }
  return null;
}

/** What a planner of `r` gets of the delegation it came with. */
export function shapeData(db: ProjectDb, r: Request): Json | null {
  const d = workInbound(db, r.id);
  if (d === null) return null;
  const brief = parse(d.brief);
  return {
    direction: "in",
    id: d.id,
    peer: peer(db, d),
    expected_base: d.expected_base,
    criteria: field(brief, "criteria"),
    feedback: field(brief, "feedback"),
    previous: field(brief, "previous"),
  };
}
