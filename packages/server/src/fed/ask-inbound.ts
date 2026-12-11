/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What an ask operation of a linked project does here (no Rust reference),
// after its signature, its link and its projects were checked. Every kind is
// applied once whatever the number of times it arrives: the offer by its ask
// id and link, a message by its id, a state or an outcome by the ask's own
// state, a withdrawal by the state of the Request. The answer says how it
// went; an operation that cannot be applied for what it is (an unknown ask,
// a closed one) is refused or late and changes nothing.

import type { ask as proto } from "@hitmeup/proto";
import { isKind, StoreError } from "@hitmeup/store";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import type { Link } from "@hitmeup/store/src/project/links.ts";
import { workAskById, workAskOriginOfAsk } from "@hitmeup/store/src/project/work-ask.ts";
import { workReceiveAskOrder } from "@hitmeup/store/src/project/work-ask-decide.ts";
import {
  workReceiveAsk,
  workReceiveAskUpdate,
  workReceivedAsk,
} from "@hitmeup/store/src/project/work-ask-receive.ts";
import { workAskTarget } from "@hitmeup/store/src/project/work-ask-target.ts";
import { workReceiveAskMessage } from "@hitmeup/store/src/project/work-ask-thread.ts";
import type { Project } from "@hitmeup/store/src/server/projects.ts";
import type { AppState } from "../state.ts";
import { cancelWithdrawn } from "../work/ask-withdraw.ts";
import { cut } from "../work/core.ts";
import { askerLine, lineOrWhy } from "./ask-line.ts";

/** How an operation went, as the signed answer says it. */
export interface Applied {
  outcome: "applied" | "late" | "refused";
  reason: string | null;
  /** Of a message: its place in the thread. */
  pos: number | null;
  /** Of an offer: the Request made. */
  request: { id: string; code: string } | null;
  /** Whether anything here changed (streams are told). */
  changed: boolean;
}

const done = (changed: boolean, more: Partial<Applied> = {}): Applied => ({
  outcome: "applied",
  reason: null,
  pos: null,
  request: null,
  changed,
  ...more,
});

const no = (reason: string, outcome: "late" | "refused" = "refused"): Applied => ({
  outcome,
  reason,
  pos: null,
  request: null,
  changed: false,
});

/** A refusal for a store rule: the rule's words; any other failure is ours and is raised. */
function refusedBy(e: unknown): Applied {
  if (isKind(e, "idempotency_key_reused"))
    return no("This ask or message id was used for another.");
  if (e instanceof StoreError && e.detail.kind === "work_rule") return no(e.detail.message);
  if (isKind(e, "not_found")) return no("This ask is not known here.");
  // Never applicable here, however often it is sent again.
  if (e instanceof StoreError && e.detail.kind === "fanout_exceeded") {
    return no(
      `The opening line of this ask reaches more people than this project's group allows (limit ${e.detail.limit}).`,
    );
  }
  if (e instanceof StoreError && e.detail.kind === "invalid") return no(e.detail.message);
  throw e;
}

/** The offer: a Request in Inbox, once. */
function offer(
  st: AppState,
  project: Project,
  db: ProjectDb,
  link: Link,
  ask: string,
  ev: Extract<proto.Event, { kind: "offer" }>,
  now: number,
): Applied {
  const offered = {
    link: link.id,
    id: ask,
    origin_project: ev.project_name,
    ticket_name: ev.ticket.name,
    ticket_title: ev.ticket.title,
    title: ev.title,
    text: ev.text,
    asker: ev.asked_by,
    previous: ev.previous ?? null,
    chain: ev.chain ?? null,
  };
  // An offer that was taken is answered with its Request before a group or a
  // writer is chosen: the answer got lost, and this project may have changed.
  try {
    const old = workReceivedAsk(db, offered);
    if (old !== null) return done(false, { request: { id: old.id, code: old.code } });
  } catch (e) {
    return refusedBy(e);
  }
  // No place and nobody to write it: this offer cannot be applied here, so it
  // ends refused with the reason, it does not wait.
  const target = workAskTarget(db);
  if (target === null) return no("This project has no person who can receive an ask.");
  const line = lineOrWhy(
    st,
    project,
    db,
    target.actor,
    target.chat_id,
    null,
    `Request from ${ev.project_name}: ${cut(ev.title, 200)}`,
    now,
  );
  if (typeof line === "string") return no(`This project's group does not take the ask: ${line}`);
  try {
    const r = workReceiveAsk(db, offered, { actor: target.actor, role: null, now }, line);
    return done(true, { request: { id: r.id, code: r.code } });
  } catch (e) {
    return refusedBy(e);
  }
}

/** A word of the asked project about the ask this project made: its state, or its end. */
function update(
  st: AppState,
  project: Project,
  db: ProjectDb,
  link: Link,
  ask: string,
  ev: proto.Event,
  op: number,
  now: number,
): Applied {
  const a = workAskById(db, link.id, ask);
  if (a === null) return no("This ask is not known here.");
  // The ask is over (withdrawn, ended, or its link revoked): the word is late.
  if (a.outcome !== null) return no("This ask has ended.", "late");
  let u: { state: string | null; outcome: string | null; data: string | null };
  if (ev.kind === "state") u = { state: ev.state, outcome: null, data: null };
  else if (ev.kind === "done") {
    // `result` is there for a chain ask only; the store keeps it for the line on the source card.
    const data =
      ev.result === undefined
        ? { commits: ev.commits }
        : { commits: ev.commits, result: ev.result };
    u = { state: null, outcome: "done", data: JSON.stringify(data) };
  } else if (ev.kind === "answered") {
    u = { state: null, outcome: "answered", data: JSON.stringify({ text: ev.text }) };
  } else if (ev.kind === "cancelled") {
    u = { state: null, outcome: "cancelled", data: JSON.stringify({ note: ev.note }) };
  } else return no("This is not a word an ask takes.");
  const post = u.outcome === null ? null : askerLine(st, project, db, a, now);
  try {
    const changed = workReceiveAskUpdate(
      db,
      { link: link.id, id: ask, request: null, ...u, op },
      post,
      now,
    );
    return done(changed);
  } catch (e) {
    return refusedBy(e);
  }
}

/** One operation `wire` of the peer over `link`, applied to `db`. Throws a retryable error when this project cannot take it yet. */
export function applyAsk(
  st: AppState,
  project: Project,
  db: ProjectDb,
  link: Link,
  wire: proto.Envelope,
  now: number,
): Applied {
  const ev = wire.event;
  switch (ev.kind) {
    case "offer":
      return offer(st, project, db, link, wire.ask, ev, now);
    case "message":
      try {
        const m = workReceiveAskMessage(
          db,
          link.id,
          wire.ask,
          {
            id: ev.message,
            author: ev.author.name,
            author_project: ev.author.project,
            text: ev.body,
            position: ev.pos,
            question: ev.question === true,
            created_at: now,
          },
          now,
        );
        // A message seen again changes nothing: streams are told once.
        return done(m.changed, { pos: m.message.position });
      } catch (e) {
        return refusedBy(e);
      }
    case "withdraw": {
      const o = workAskOriginOfAsk(db, link.id, wire.ask);
      if (o === null) return no("This ask is not known here.");
      return done(
        cancelWithdrawn(st, project, db, o.request_id, now, link.alias || link.peer_name),
      );
    }
    case "order":
      try {
        return done(workReceiveAskOrder(db, link.id, wire.ask, now));
      } catch (e) {
        return refusedBy(e);
      }
    case "withdrawn":
      // The asking project already knows it took the ask back.
      return done(false);
    default:
      return update(st, project, db, link, wire.ask, ev, wire.op, now);
  }
}
