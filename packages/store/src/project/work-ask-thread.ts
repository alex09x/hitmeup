/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The thread of an ask: the same messages on the Ticket's side and the
// Request's side. The asked project numbers them (position), so both read
// them in one order; a message of the asking project waits with no position
// ("pending") until the answer carries its number. Messages are kept in the
// database and sent through the ask outbox, so a restart or a peer that is
// away loses none.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { type By, requestTx, ticketTx } from "./work.ts";
import { type AskOrigin, getAsk, originOf, originOfAsk } from "./work-ask.ts";
import { cancelJobsTx, startJobTx } from "./work-ask-job-state.ts";
import { enqueueAsk } from "./work-ask-outbox.ts";
import { replyToPlannerTx } from "./work-ask-reply.ts";
import { noteQuestionTx, noteReplyTx, refuseIfReachedTx } from "./work-ask-rounds.ts";
import { rule, senderTx } from "./work-sender.ts";

/** One message of a thread. */
export interface AskMessage {
  link_id: string;
  ask_id: string;
  id: string;
  /** The author's display name and the name of the project they write from. */
  author: string;
  author_project: string;
  /** Its place in the thread; null while the asked project has not numbered it. */
  position: number | null;
  text: string;
  created_at: number;
}

/** A message to post. */
export interface NewAskMessage {
  /** Made by the caller once per message: a repeat of the command carries the same one. */
  id: string;
  author: string;
  author_project: string;
  text: string;
  /** A question of a planner to the other project's coordinator; it is not stored, only sent and acted on. */
  question?: boolean;
}

/** A message that comes from the peer. */
export interface AskIncoming extends NewAskMessage {
  /** Set by the asked project, so always there when it comes from there. */
  position: number | null;
  created_at: number;
}

const COLS = "link_id, ask_id, id, author, author_project, position, text, created_at";

const notFound = () => new StoreError({ kind: "not_found" });

function message(c: Database, link: string, ask: string, id: string): AskMessage | null {
  return c
    .query<AskMessage, [string, string, string]>(
      `SELECT ${COLS} FROM work_ask_messages WHERE link_id=?1 AND ask_id=?2 AND id=?3`,
    )
    .get(link, ask, id);
}

/** The thread of ask `ask` over `link`: numbered messages in order, then the pending ones as posted. */
export function threadTx(c: Database, link: string, ask: string): AskMessage[] {
  return c
    .query<AskMessage, [string, string]>(
      `SELECT ${COLS} FROM work_ask_messages WHERE link_id=?1 AND ask_id=?2
        ORDER BY position IS NULL, position, created_at, id`,
    )
    .all(link, ask);
}

function next(c: Database, link: string, ask: string): number {
  return (
    c
      .query<{ n: number }, [string, string]>(
        "SELECT coalesce(max(position),0)+1 AS n FROM work_ask_messages WHERE link_id=?1 AND ask_id=?2",
      )
      .get(link, ask)?.n ?? 1
  );
}

/** Keep message `m` once: the same id again with the same words is the same message. */
function keep(c: Database, link: string, ask: string, m: AskIncoming): AskMessage {
  const old = message(c, link, ask, m.id);
  if (old !== null) {
    if (old.text !== m.text || old.author !== m.author) {
      throw new StoreError({ kind: "idempotency_key_reused" });
    }
    return old;
  }
  c.query(
    `INSERT INTO work_ask_messages(link_id,ask_id,id,author,author_project,position,text,created_at)
      VALUES(?1,?2,?3,?4,?5,?6,?7,?8)`,
  ).run(link, ask, m.id, m.author, m.author_project, m.position, m.text, m.created_at);
  const made = message(c, link, ask, m.id);
  if (made === null) throw notFound();
  return made;
}

const wire = (m: AskMessage) => ({
  kind: "message",
  id: m.id,
  author: m.author,
  author_project: m.author_project,
  text: m.text,
  created_at: m.created_at,
  position: m.position,
});

/**
 * `by` posts `m` to the thread of the ask `ask` this project sent over `link`
 * (the Ticket's side), inside `tx`: it waits for its number and is queued for
 * the asked project.
 */
export function postTicketSideTx(
  tx: Database,
  projectId: string,
  link: string,
  ask: string,
  m: NewAskMessage,
  by: By,
): AskMessage {
  const own = getAsk(tx, link, ask);
  if (own === null) throw notFound();
  // A chain ask has no Ticket whose thread this side writes from.
  const t = own.ticket_id === null ? null : ticketTx(tx, own.ticket_id);
  if (t === null) throw notFound();
  senderTx(tx, projectId, t.chat_id, by, t.request_seq);
  const again = message(tx, link, ask, m.id);
  if (again !== null) return keep(tx, link, ask, { ...m, position: null, created_at: by.now });
  if (own.outcome !== null) throw rule("This ask ended: its thread is closed.");
  const made = keep(tx, link, ask, { ...m, position: null, created_at: by.now });
  enqueueAsk(tx, link, ask, "out", wire(made), by.now);
  // A word of this side after a question of the peer's planner closes a round.
  noteReplyTx(tx, link, ask, made.text, by.now);
  return made;
}

/**
 * `by` posts `m` to the thread of ask `ask` over `link`, from this side: the
 * Ticket's (the ask is open) or the Request's (it is not closed). The
 * Request's side numbers it at once; the Ticket's waits for the number.
 */
export function workPostAsk(
  db: ProjectDb,
  link: string,
  ask: string,
  m: NewAskMessage,
  by: By,
): AskMessage {
  return write(db, (c) =>
    immediate(c, (tx) => {
      if (m.text.trim() === "") throw rule("A message needs words.");
      if (getAsk(tx, link, ask) !== null) {
        const known = message(tx, link, ask, m.id) !== null;
        const made = postTicketSideTx(tx, db.projectId, link, ask, m, by);
        // A person's word in the thread ends the wait of the coordinator for the question.
        if (!known) cancelJobsTx(tx, link, ask, "a person answered", by.now);
        return made;
      }
      const o = originOfAsk(tx, link, ask);
      if (o === null) throw notFound();
      const r = requestTx(tx, o.request_id);
      if (r === null) throw notFound();
      senderTx(tx, db.projectId, r.chat_id, by, r.created_seq);
      const again = message(tx, link, ask, m.id);
      if (again !== null)
        return keep(tx, link, ask, { ...m, position: again.position, created_at: by.now });
      if (r.state === "done" || r.state === "cancelled") {
        throw rule(`The Request is ${r.state}: its thread is closed.`);
      }
      const made = keep(tx, link, ask, {
        ...m,
        position: next(tx, link, ask),
        created_at: by.now,
      });
      if (!o.undeliverable) enqueueAsk(tx, link, ask, "in", wire(made), by.now);
      return made;
    }),
  );
}

/**
 * The planner of the asked project writes `m` into the thread of the ask
 * Request `o` came in by, inside `tx`: numbered at once and queued for the peer.
 */
export function postPlannerTx(
  tx: Database,
  o: AskOrigin,
  m: NewAskMessage,
  now: number,
): AskMessage {
  const made = keep(tx, o.link_id, o.ask_id, {
    ...m,
    position: next(tx, o.link_id, o.ask_id),
    created_at: now,
  });
  if (m.question === true) noteQuestionTx(tx, o.link_id, o.ask_id, made.text);
  if (!o.undeliverable) {
    const event = m.question === true ? { ...wire(made), question: true } : wire(made);
    enqueueAsk(tx, o.link_id, o.ask_id, "in", event, now);
  }
  return made;
}

/** What a message of the peer did here. */
export interface AskReceived {
  message: AskMessage;
  /** False for a message seen again: nothing was stored or numbered. */
  changed: boolean;
}

/**
 * A message of the peer arrives for ask `ask` over `link`. At the asked
 * project it is numbered and the number is sent back; at the asking one it
 * carries the number the asked project gave. A repeat changes nothing.
 */
export function workReceiveAskMessage(
  db: ProjectDb,
  link: string,
  ask: string,
  m: AskIncoming,
  now: number,
): AskReceived {
  return write(db, (c) =>
    immediate(c, (tx) => {
      if (m.text.trim() === "") throw rule("A message needs words.");
      if (getAsk(tx, link, ask) !== null) {
        if (m.position === null) throw rule("The asked project numbers its messages.");
        const old = message(tx, link, ask, m.id);
        // After the limit no new question of the peer's planner is accepted.
        if (old === null && m.question === true) refuseIfReachedTx(tx, link, ask);
        const numbered = old !== null && old.position === null;
        if (numbered) {
          tx.query(
            "UPDATE work_ask_messages SET position=?4 WHERE link_id=?1 AND ask_id=?2 AND id=?3",
          ).run(link, ask, m.id, m.position);
        }
        const kept = keep(tx, link, ask, m);
        // A new question of the peer's planner in an open ask is one for the coordinator here;
        // any other message of the peer (a human's word, an answer) starts nothing.
        if (old === null && m.question === true) {
          noteQuestionTx(tx, link, ask, kept.text);
          startJobTx(tx, link, ask, kept.id, now);
        }
        return { message: kept, changed: old === null || numbered };
      }
      const o = originOfAsk(tx, link, ask);
      if (o === null) throw notFound();
      const seen = message(tx, link, ask, m.id);
      const made = keep(tx, link, ask, { ...m, position: seen?.position ?? next(tx, link, ask) });
      if (seen === null && !o.undeliverable) {
        enqueueAsk(tx, link, ask, "in", { kind: "ack", id: made.id, position: made.position }, now);
      }
      if (seen === null) {
        // The same word closes the round here as it did where it was written.
        noteReplyTx(tx, link, ask, made.text, now);
        replyToPlannerTx(tx, o, made.text, now);
      }
      return { message: made, changed: seen === null };
    }),
  );
}

/** The asked project numbered the pending message `id` of the asking one; whether the number was set. */
export function workReceiveAskAck(
  db: ProjectDb,
  link: string,
  ask: string,
  id: string,
  position: number,
): boolean {
  return write(
    db,
    (c) =>
      c
        .query(
          `UPDATE work_ask_messages SET position=?4 WHERE link_id=?1 AND ask_id=?2 AND id=?3
            AND position IS NULL AND NOT EXISTS(SELECT 1 FROM work_ask_messages o
                WHERE o.link_id=?1 AND o.ask_id=?2 AND o.position=?4)`,
        )
        .run(link, ask, id, position).changes !== 0,
  );
}

/** The thread of ask `ask` over `link`. */
export const workAskThread = (db: ProjectDb, link: string, ask: string) =>
  read(db, (c) => threadTx(c, link, ask));

/** The thread of Ticket `ticket`'s newest ask (empty when it asked none). */
export function workAskThreadOfTicket(db: ProjectDb, ticket: string): AskMessage[] {
  return read(db, (c) => {
    const a = c
      .query<{ link_id: string; id: string }, [string]>(
        "SELECT link_id, id FROM work_asks WHERE ticket_id=?1 ORDER BY created_at DESC, id DESC LIMIT 1",
      )
      .get(ticket);
    return a === null ? [] : threadTx(c, a.link_id, a.id);
  });
}

/** The thread of the ask Request `request` came in by (empty when it came by none). */
export function workAskThreadOfRequest(db: ProjectDb, request: string): AskMessage[] {
  return read(db, (c) => {
    const o = originOf(c, request);
    return o === null ? [] : threadTx(c, o.link_id, o.ask_id);
  });
}
