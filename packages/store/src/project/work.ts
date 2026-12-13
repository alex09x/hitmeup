/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board (hitmeup-store project/work.rs): Requests and their Tickets.
// This file holds what they are and how they are read; the changes are in
// work-requests.ts and work-tickets.ts.
//
// Every change is checked against the item's revision inside its
// transaction (`stale` for an older one), and is written together with its
// line in the item's thread and its journal entry: all of it, or nothing.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import { StoreError } from "../error.ts";
import { event } from "./events.ts";
import type { ProjectDb } from "./index.ts";
import type { Recipient } from "./message-types.ts";
import type { NewMessage, SendLimits } from "./messages.ts";
import { type Blocker, blockersTx } from "./work-sender.ts";

/** A Request. */
export interface Request {
  id: string;
  /** Its short name (`site`). */
  code: string;
  title: string;
  /** The wish, in its author's words. */
  text: string;
  spec: string | null;
  /** How many times the spec was written (0: none yet). */
  spec_rev: number;
  /** The spec revision a person accepted. */
  accepted_spec_rev: number | null;
  state: string;
  /** A cancel that waits for a Ticket past its landing boundary. */
  cancel_pending: boolean;
  rev: number;
  /** The group its thread is in. */
  chat_id: string;
  /** Its thread (the id of its first message). */
  thread_id: string;
  next_ticket: number;
  /** Where it came from, when another project handed it over. */
  origin: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  /** The seq of its first line: who joined a `from_join` group later does not see it. */
  created_seq: number;
  /** The GitHub issue it was made from (`owner/name`, lower case), or null. */
  issue_repo: string | null;
  issue_number: number | null;
  issue_url: string | null;
  /** The GitHub login of the issue's author, as GitHub spells it. */
  issue_author: string | null;
  /** `pending`: an external author's issue waits for a person; `none` when no approval is needed. */
  approval: Approval;
  /** It runs with no person (an issue of a trusted author, the project setting on). */
  auto: boolean;
  /** `urgent` for a Request the system opens for something that stops the project (a red base branch). */
  priority: RequestPriority;
}

export type RequestPriority = "urgent" | "normal" | "low";

/** Where a Request made from an issue stands with the people of the project. */
export type Approval = "none" | "pending" | "approved" | "rejected";

/** A Ticket. */
export interface Ticket {
  id: string;
  request_id: string;
  /** Its Request's code (read with it). */
  code: string;
  /** Its number in its Request (`site#2`: 2). */
  n: number;
  title: string;
  text: string;
  /** JSON list of `{"id": "c1", "text": …}`. */
  criteria: string;
  criteria_rev: number;
  /** The name of the check profile it is checked with. */
  profile: string | null;
  state: string;
  /** What a Ready or Running Ticket is for: `build` or `fix`. */
  purpose: string;
  /** Why it waits, when it does (`person`, `lead`, `no_runner`, `failed_checks`). */
  waits: string | null;
  /** The words of the last move. */
  note: string | null;
  fix_round: number;
  review_rounds: number;
  /** Who holds it while it runs. */
  holder: string | null;
  rev: number;
  thread_id: string;
  /** The group of its Request (read with it). */
  chat_id: string;
  created_by: string;
  created_at: number;
  updated_at: number;
  /** The seq of its first line. */
  created_seq: number;
  /** The fence of its newest claim; 0: never claimed. */
  fence: number;
  /** Runs in a row that ended with no green result. */
  failed_runs: number;
  /** The seq of its Request's first line: a Ticket is seen with its Request, never without it. */
  request_seq: number;
  candidate_id: string | null;
  accepted_candidate_id: string | null;
  failed_reviews: number;
  fix_source_id: string | null;
  queue_hold: boolean;
  /** A stronger agent was asked for after the failed reviews were used up (until a review passes). */
  escalated: boolean;
}

export type { Blocker };

/**
 * Whether a Ticket's `waits` lets a person act on it as on one that waits for
 * a person: `person`, or `lead` (it waits for the lead after failed Runs in a
 * row, and a person may still return, edit or cancel it).
 */
export const personMayAct = (waits: string | null): boolean =>
  waits === "person" || waits === "lead";

/** One entry of the journal. */
export interface LogEntry {
  run_id: string | null;
  seq: number;
  rev: number;
  op: string;
  actor_id: string;
  from_state: string | null;
  to_state: string | null;
  note: string | null;
  message_id: string | null;
  created_at: number;
}

/**
 * The line a change writes into the item's thread: a message and who gets
 * it (nobody is woken by it; the server resolves the audience), held to the
 * limits of a send.
 */
export interface Post {
  msg: NewMessage;
  recipients: Recipient[];
  limits: SendLimits;
}

/** Who changes an item, and when. */
export interface By {
  /** The principal that asked. */
  actor: string;
  /** The functional role its right to ask rests on (`coordinator`), if one: checked again inside the change's transaction. */
  role: string | null;
  /** Now, unix ms. */
  now: number;
}

export const REQ = `id, code, title, text, spec, spec_rev, accepted_spec_rev, state,
  cancel_pending, rev, chat_id, thread_id, next_ticket, origin, created_by, created_at, updated_at,
  created_seq, issue_repo, issue_number, issue_url, issue_author, approval, auto, priority`;

export const TICKET = `t.id AS id, t.request_id AS request_id, r.code AS code, t.n AS n, t.title AS title,
  t.text AS text, t.criteria AS criteria, t.criteria_rev AS criteria_rev, t.profile AS profile,
  t.state AS state, t.purpose AS purpose, t.waits AS waits, t.note AS note, t.fix_round AS fix_round,
  t.holder AS holder, t.rev AS rev, t.thread_id AS thread_id, r.chat_id AS chat_id,
  t.created_by AS created_by, t.created_at AS created_at, t.updated_at AS updated_at,
  t.created_seq AS created_seq, t.fence AS fence, t.failed_runs AS failed_runs, r.created_seq AS request_seq,
  t.candidate_id AS candidate_id, t.accepted_candidate_id AS accepted_candidate_id,
  t.failed_reviews AS failed_reviews, t.fix_source_id AS fix_source_id, t.queue_hold AS queue_hold,
  t.escalated AS escalated, t.review_rounds AS review_rounds`;

export const TICKET_FROM = "work_tickets t JOIN work_requests r ON r.id=t.request_id";

/** A Request row as stored. */
export type RequestRow = Omit<Request, "cancel_pending" | "auto"> & {
  cancel_pending: number;
  auto: number;
};
/** A Ticket row as read. */
export type TicketRow = Omit<Ticket, "queue_hold" | "escalated"> & {
  queue_hold: number;
  escalated: number;
};

export const requestRow = (r: RequestRow): Request => ({
  ...r,
  cancel_pending: r.cancel_pending !== 0,
  auto: r.auto !== 0,
});
export const ticketRow = (r: TicketRow): Ticket => ({
  ...r,
  queue_hold: r.queue_hold !== 0,
  escalated: r.escalated !== 0,
});

/** The Request `key` names (its id, or its code in any case). */
export function requestTx(c: Database, key: string): Request | null {
  const r = c
    .query<RequestRow, [string]>(`SELECT ${REQ} FROM work_requests WHERE id=?1 OR code=?1`)
    .get(key);
  return r === null ? null : requestRow(r);
}

/** The Ticket with id `id`. */
export function ticketTx(c: Database, id: string): Ticket | null {
  const r = c
    .query<TicketRow, [string]>(`SELECT ${TICKET} FROM ${TICKET_FROM} WHERE t.id=?1`)
    .get(id);
  return r === null ? null : ticketRow(r);
}

/** The item must be at `ifRev` (a change since then: `stale`). */
export function atRev(now: number, ifRev: number): void {
  if (now !== ifRev) throw new StoreError({ kind: "stale", rev: now });
}

/** An entry's from and to states. */
export type States = readonly [from: string | null, to: string | null];

/** One journal entry, inside the change's transaction. */
export function logTx(
  c: Database,
  kind: string,
  item: string,
  rev: number,
  op: string,
  actor: string,
  [from, to]: States,
  note: string | null,
  message: string | null,
  at: number,
): void {
  c.query(
    `INSERT INTO work_log(item_kind, item_id, rev, op, actor_id, from_state, to_state, note,
           message_id, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)`,
  ).run(kind, item, rev, op, actor, from, to, note, message, at);
}

/** The event that tells streams an item changed (ids and state only; who may see it is decided when it is shown). */
export function changedTx(
  c: Database,
  kind: string,
  item: string,
  chat: string,
  state: string,
  rev: number,
  at: number,
): void {
  const payload = `{"kind":"${kind}","id":"${item}","chat_id":"${chat}","state":"${state}","rev":${rev}}`;
  event(c, "work.updated", item, null, payload, at);
}

/** The Request `key` names: its id, or its code. */
export function workRequest(db: ProjectDb, key: string): Request | null {
  return read(db, (c) => requestTx(c, key));
}

/** The Requests in one of `states` (all of them when empty), the one changed last first. */
export function workRequests(db: ProjectDb, states: readonly string[]): Request[] {
  return read(db, (c) =>
    c
      .query<RequestRow, []>(`SELECT ${REQ} FROM work_requests ORDER BY updated_at DESC, id DESC`)
      .all()
      .map(requestRow)
      .filter((r) => states.length === 0 || states.includes(r.state)),
  );
}

/** Ticket `n` of the Request with id `requestId`. */
export function workTicket(db: ProjectDb, requestId: string, n: number): Ticket | null {
  const r = read(db, (c) =>
    c
      .query<TicketRow, [string, number]>(
        `SELECT ${TICKET} FROM ${TICKET_FROM} WHERE t.request_id=?1 AND t.n=?2`,
      )
      .get(requestId, n),
  );
  return r === null ? null : ticketRow(r);
}

/** The Ticket with id `id`. */
export function workTicketById(db: ProjectDb, id: string): Ticket | null {
  return read(db, (c) => ticketTx(c, id));
}

/** The Tickets of one Request, or of all (null), in their order. */
export function workTickets(db: ProjectDb, requestId: string | null): Ticket[] {
  return read(db, (c) => {
    // Two statements, so the Tickets of one Request are found by their index.
    const rows =
      requestId === null
        ? c
            .query<TicketRow, []>(
              `SELECT ${TICKET} FROM ${TICKET_FROM} ORDER BY r.created_at, r.id, t.n`,
            )
            .all()
        : c
            .query<TicketRow, [string]>(
              `SELECT ${TICKET} FROM ${TICKET_FROM} WHERE t.request_id=?1 ORDER BY t.n`,
            )
            .all(requestId);
    return rows.map(ticketRow);
  });
}

/** The Tickets that Ticket `id` waits for, in order. */
export function workBlockers(db: ProjectDb, id: string): Blocker[] {
  return read(db, (c) => blockersTx(c, id));
}

/** The journal of item `id`, oldest first. */
export function workLog(db: ProjectDb, id: string): LogEntry[] {
  return read(db, (c) =>
    c
      .query<LogEntry, [string]>(
        `SELECT seq, rev, op, actor_id, from_state, to_state, note, message_id, created_at,
                 COALESCE(run_id, CASE WHEN item_kind='request' AND op='shape_claim' THEN
                   (SELECT min(h.id) FROM work_shape_runs h JOIN work_sources s ON s.run_id=h.id
                    WHERE h.request_id=work_log.item_id AND h.request_rev=work_log.rev
                      AND h.agent_id=work_log.actor_id AND s.item_kind='request'
                      AND s.item_id=work_log.item_id AND s.created_at=0 HAVING count(*)=1) END) AS run_id
                 FROM work_log WHERE item_id=?1 ORDER BY seq`,
      )
      .all(id),
  );
}
