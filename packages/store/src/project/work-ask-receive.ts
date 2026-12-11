/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a peer's ask sends here (the signed delivery is the server's; these
// are the rules of the data). At the asked project an offer becomes a
// Request in Inbox, once: the link and the ask id name it. At the asking
// project the peer's update moves the ask.

import type { Database } from "bun:sqlite";
import { work as proto, ulid } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { writeTx } from "./messages.ts";
import { type By, changedTx, logTx, type Post, type Request, requestTx } from "./work.ts";
import { originOfAsk } from "./work-ask.ts";
import { checkPreviousReceived, copyThreadTx } from "./work-ask-chain.ts";
import { type AskUpdate, applyAskUpdate } from "./work-ask-end.ts";
import { noteObjectionTx } from "./work-ask-rounds.ts";
import { linkActive } from "./work-delegate.ts";
import { rule, senderTx } from "./work-sender.ts";

/** An offer of the peer: the ask as the asking project tells it. */
export interface AskOffer {
  /** The link here to the asking project. */
  link: string;
  /** The ask's id, made by the asking project. */
  id: string;
  /** The asking project's name as it is shown here. */
  origin_project: string;
  /** The Ticket that asks: its name (`code#n`) and title. */
  ticket_name: string;
  ticket_title: string;
  title: string;
  text: string;
  /** The display name of the person who asked. */
  asker: string;
  /** The earlier ask over this link that this one objects to. */
  previous?: string | null;
  /** Set when a chain rule of the asking project sent it: the depth of the Request made here and its source there. */
  chain?: { depth: number; source: string } | null;
}

const notFound = () => new StoreError({ kind: "not_found" });

/** The Request an earlier arrival of offer `o` made (null: none yet); another ask under the same id is `idempotency_key_reused`. */
function receivedTx(tx: Database, o: AskOffer): Request | null {
  const old = originOfAsk(tx, o.link, o.id);
  if (old === null) return null;
  const r = requestTx(tx, old.request_id);
  if (r === null) throw notFound();
  if (
    r.title !== o.title ||
    r.text !== o.text ||
    old.origin_ticket !== o.ticket_name ||
    old.origin_title !== o.ticket_title ||
    old.previous_ask !== (o.previous ?? null) ||
    old.depth !== (o.chain?.depth ?? 0) ||
    old.chain_source !== (o.chain?.source ?? null)
  ) {
    throw new StoreError({ kind: "idempotency_key_reused" });
  }
  return r;
}

/**
 * The Request offer `o` made when it first arrived, or null when it did not
 * yet. It is asked before a group or a writer is chosen: an offer that was
 * taken needs neither again.
 */
export function workReceivedAsk(db: ProjectDb, o: AskOffer): Request | null {
  return read(db, (c) => receivedTx(c, o));
}

/**
 * Record offer `o`: a new Request in Inbox of the group of `post`, written
 * by `by` (a local person who may write there), with its first line `post`.
 * The same offer again (the same link and ask id) makes nothing and answers
 * with the Request made then.
 */
export function workReceiveAsk(db: ProjectDb, o: AskOffer, by: By, post: Post): Request {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const old = receivedTx(tx, o);
      if (old !== null) return old;
      if (!linkActive(tx, o.link)) throw rule("The link of this ask is not active.");
      if (o.title.trim() === "" || o.text.trim() === "")
        throw rule("An ask needs a title and words.");
      const previous = o.previous ?? null;
      if (previous !== null) checkPreviousReceived(tx, o.link, previous);
      const chain = o.chain ?? null;
      if (chain !== null && (!Number.isInteger(chain.depth) || chain.depth < 1))
        throw rule("A chain ask's depth is 1 or more.");
      const chat = post.msg.chat_id;
      senderTx(tx, db.projectId, chat, by, null);
      const id = ulid();
      const base = proto.codeFrom(o.title);
      let code = base;
      for (let n = 2; n < 1000; n++) {
        if (requestTx(tx, code) === null) break;
        const tail = String(n);
        code = `${base.slice(0, Math.min(base.length, 12 - tail.length))}${tail}`;
      }
      const seq = writeTx(db, tx, post.msg, [], post.recipients, post.limits);
      tx.query(
        `INSERT INTO work_requests(id,code,title,text,state,chat_id,thread_id,
                created_by,created_at,updated_at,created_seq)
                VALUES(?1,?2,?3,?4,'inbox',?5,?6,?7,?8,?8,?9)`,
      ).run(id, code, o.title, o.text, chat, post.msg.id, by.actor, by.now, seq);
      tx.query(
        `INSERT INTO work_ask_origins(request_id,link_id,ask_id,origin_project,origin_ticket,
                origin_title,asker,created_at,previous_ask,depth,chain_source)
                VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)`,
      ).run(
        id,
        o.link,
        o.id,
        o.origin_project,
        o.ticket_name,
        o.ticket_title,
        o.asker,
        by.now,
        previous,
        chain?.depth ?? 0,
        chain?.source ?? null,
      );
      // The thread of the new ask starts with the old one: the planner reads the whole history.
      if (previous !== null) {
        copyThreadTx(tx, o.link, previous, o.id);
        // The same objection closes the same round here as it did where it was sent.
        noteObjectionTx(tx, o.link, o.id, o.text, by.now);
      }
      logTx(
        tx,
        "request",
        id,
        1,
        "ask_offer",
        by.actor,
        [null, "inbox"],
        null,
        post.msg.id,
        by.now,
      );
      changedTx(tx, "request", id, chat, "inbox", 1, by.now);
      const made = requestTx(tx, id);
      if (made === null) throw notFound();
      return made;
    }),
  );
}

/** The peer tells ask `u.id` its Request's state or its end; whether the ask changed. */
export function workReceiveAskUpdate(
  db: ProjectDb,
  u: AskUpdate,
  post: Post | null,
  now: number,
): boolean {
  return write(db, (c) => immediate(c, (tx) => applyAskUpdate(db, tx, u, post, now)));
}
