/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead's decisions that change the plan of a Request: split (new Tickets
// in the Request, the original superseded, the Tickets that waited for it
// wait for the new ones) and replan (the Request goes back to Shaping with
// the lead's reason as the Coordinator's feedback, the Ticket superseded).
// Also the end of a Ticket that the lead's close shares with them.

import type { Database } from "bun:sqlite";
import { type lead, work as proto, ulid } from "@hitmeup/proto";
import type { ProjectDb } from "./index.ts";
import { writeTx } from "./messages.ts";
import {
  type By,
  changedTx,
  logTx,
  type Post,
  type Request,
  requestTx,
  type Ticket,
  ticketTx,
} from "./work.ts";
import { withdrawOfTicket } from "./work-ask-end.ts";
import { setBlocksTx } from "./work-blocks.ts";
import { openTx, retireTx } from "./work-dispatch.ts";
import { lineTx } from "./work-run-end.ts";
import { rule } from "./work-sender.ts";
import { lineOf, record, releaseDependents } from "./work-shape.ts";

/** Where the lead's decision writes its lines, and their longest body. */
export interface LeadLines {
  post: Post;
  body_chars: number;
}

/** Criteria as a Ticket keeps them: JSON of `{"id": "c1", "text": …}`. */
export const criteriaJson = (list: readonly string[]): string =>
  JSON.stringify(list.map((text, i) => ({ id: `c${i + 1}`, text })));

/** The Request of Ticket `t`, which must be in Building (and not being cancelled). */
export function buildingOf(c: Database, t: Ticket): Request {
  const r = requestTx(c, t.request_id);
  if (r === null) throw rule("The Ticket's Request is gone.");
  if (r.state !== "building" || r.cancel_pending) {
    throw rule(`Tickets start when their Request is in Building; ${r.code} is in ${r.state}.`);
  }
  return r;
}

/**
 * End Ticket `t` as `to` (cancelled or superseded) with note `note`: an ask
 * it holds is withdrawn, its intent and claimed Run retired, and the journal
 * says `op` with `reason`.
 */
export function endTicketTx(
  db: ProjectDb,
  c: Database,
  t: Ticket,
  to: "cancelled" | "superseded",
  note: string,
  op: string,
  reason: string,
  by: By,
  line: string | null,
): void {
  withdrawOfTicket(db, c, t.id, by);
  retireTx(c, t.id, by.now);
  const now = ticketTx(c, t.id) ?? t;
  c.query(
    "UPDATE work_tickets SET state=?2, waits=NULL, holder=NULL, note=?3, rev=rev+1, updated_at=?4 WHERE id=?1",
  ).run(t.id, to, note, by.now);
  logTx(c, "ticket", t.id, now.rev + 1, op, by.actor, [t.state, to], reason, line, by.now);
  changedTx(c, "ticket", t.id, t.chat_id, to, now.rev + 1, by.now);
}

/**
 * The Tickets of the Request of Ticket `old` (of group `chat`) that waited
 * for it wait for `fresh` instead (each of them). The Tickets of other
 * Requests (a follow-up Request's recorded source among them) keep waiting
 * for `old`: a superseded blocker hands them to a person (handOffTx), they
 * never go Ready through a replacement. A Ticket of another group in
 * `fresh`, or a wait that would close a circle, is refused.
 */
export function repointTx(c: Database, old: string, chat: string, fresh: readonly string[]): void {
  // A split's Tickets are of the same group (the Ticket's own Request).
  for (const n of fresh) {
    if (ticketTx(c, n)?.chat_id !== chat) {
      throw rule("A Ticket waits only for other Tickets of its own group.");
    }
  }
  const deps = c
    .query<{ id: string }, [string]>(
      `SELECT b.ticket_id AS id FROM work_blocks b JOIN work_tickets d ON d.id=b.ticket_id
        WHERE b.blocked_by=?1
          AND d.request_id=(SELECT request_id FROM work_tickets WHERE id=?1)`,
    )
    .all(old);
  const circle = c.query<{ x: number }, [string, string]>(
    `WITH RECURSIVE up(t) AS (SELECT ?1 UNION SELECT blocked_by FROM work_blocks, up
       WHERE ticket_id=up.t) SELECT EXISTS(SELECT 1 FROM up WHERE t=?2) AS x`,
  );
  const add = c.query("INSERT OR IGNORE INTO work_blocks(ticket_id, blocked_by) VALUES (?1,?2)");
  const drop = c.query("DELETE FROM work_blocks WHERE ticket_id=?1 AND blocked_by=?2");
  for (const { id } of deps) {
    for (const n of fresh) {
      if (n === id || circle.get(n, id)?.x === 1) {
        throw rule("These Tickets would wait for each other in a circle.");
      }
      add.run(id, n);
    }
    drop.run(id, old);
  }
}

/**
 * Ticket `t` was superseded by the lead: the Tickets still waiting for it
 * (those of other Requests, a follow-up Request's among them, which
 * repointTx left on it) are handed to a person, as for any superseded blocker.
 * `own`: the Request whose Tickets are left as they are.
 */
export function handOffTx(
  db: ProjectDb,
  c: Database,
  t: Ticket,
  by: By,
  lines: LeadLines,
  own: string | null,
): void {
  const ended = ticketTx(c, t.id) ?? t;
  releaseDependents(db, c, ended, by, lines.post, lines.body_chars, "superseded", own);
}

/**
 * Split: the new Tickets of `d` are made in the Request of `t` (those that
 * wait for none of their siblings Ready, the others in Backlog), the waits
 * among them set, the Tickets that waited for `t` wait for all of them, and
 * `t` is superseded. The new Tickets, in order.
 */
export function splitTx(
  db: ProjectDb,
  c: Database,
  t: Ticket,
  d: Extract<lead.Decision, { kind: "split" }>,
  by: By,
  lines: LeadLines,
  line: string | null,
): Ticket[] {
  const r = buildingOf(c, t);
  const ids = d.tickets.map(() => ulid());
  const names = d.tickets.map((_, i) => `${r.code}#${r.next_ticket + i}`);
  d.tickets.forEach((item, i) => {
    const id = ids[i] ?? "";
    const n = r.next_ticket + i;
    const ready = item.blocked_by.length === 0;
    const state = ready ? "ready" : "backlog";
    const first = lineOf(lines.post, r.thread_id);
    const msg = {
      ...first.msg,
      thread_id: first.msg.id,
      reply_to: null,
      body: `${r.code}#${n}: ${ready ? "Ready" : "Backlog"}. ${item.title}`,
    };
    const seq = writeTx(db, c, msg, [], first.recipients, first.limits);
    c.query(
      `INSERT INTO work_tickets(id,request_id,n,title,text,criteria,profile,state,
              thread_id,created_by,created_at,updated_at,created_seq)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?11,?12)`,
    ).run(
      id,
      r.id,
      n,
      item.title,
      item.text,
      criteriaJson(item.criteria),
      item.profile,
      state,
      msg.id,
      by.actor,
      by.now,
      seq,
    );
    c.query("INSERT INTO work_shape_tickets(ticket_id) VALUES(?1)").run(id);
    if (ready) openTx(c, id, 1, "build", by.now);
    const note = `Split from ${t.code}#${t.n}.`;
    logTx(c, "ticket", id, 1, "planned", by.actor, [null, state], note, msg.id, by.now);
    changedTx(c, "ticket", id, r.chat_id, state, 1, by.now);
  });
  d.tickets.forEach((item, i) => {
    const blocks = item.blocked_by.map((n) => ids[n - 1] ?? "");
    setBlocksTx(c, ids[i] ?? "", blocks);
  });
  c.query("UPDATE work_requests SET next_ticket=next_ticket+?2 WHERE id=?1").run(r.id, ids.length);
  repointTx(c, t.id, t.chat_id, ids);
  const note = `Split by the lead into ${names.join(", ")}: ${d.reason}`;
  endTicketTx(db, c, t, "superseded", note, "lead_split", d.reason, by, line);
  handOffTx(db, c, t, by, lines, null);
  return ids.flatMap((id) => ticketTx(c, id) ?? []);
}

/**
 * Replan: the Request of `t` goes from Building back to Shaping (the move
 * the lead may make), with the lead's reason as the Coordinator's feedback
 * and the earlier plan kept readable; `t` is superseded. Its other Tickets
 * keep their state.
 */
export function replanTx(
  db: ProjectDb,
  c: Database,
  t: Ticket,
  d: Extract<lead.Decision, { kind: "replan" }>,
  by: By,
  lines: LeadLines,
  line: string | null,
): void {
  const r = requestTx(c, t.request_id);
  if (r === null) throw rule("The Ticket's Request is gone.");
  const refused = proto.requestMove(r.state as proto.RequestState, "shaping", "lead");
  if (refused !== undefined) throw rule(refused);
  if (r.cancel_pending) {
    throw rule("A cancel of this Request waits for a Ticket that is landing; it is not replanned.");
  }
  const note = `Superseded: the lead sent ${r.code} back to Shaping: ${d.reason}`;
  endTicketTx(db, c, t, "superseded", note, "lead_replan", d.reason, by, line);
  // The Request's own Tickets are shaped again; those of other Requests that
  // waited for `t` wait for a person.
  handOffTx(db, c, t, by, lines, r.id);
  c.query(
    `INSERT INTO work_shapes(request_id,status,feedback) VALUES (?1,'ready',?2)
       ON CONFLICT(request_id) DO UPDATE SET status='ready', feedback=excluded.feedback,
         failed=0, why=NULL`,
  ).run(r.id, d.reason);
  const said = `${r.code}: back to Shaping by the lead (${t.code}#${t.n}): ${d.reason}`;
  const requestLine = lineTx(db, c, lineOf(lines.post, r.thread_id), said, lines.body_chars);
  const fresh = requestTx(c, r.id) ?? r;
  record(c, fresh, "shaping", by, "lead_replan", d.reason, requestLine);
}
