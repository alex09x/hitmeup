/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Sending an ask and taking it back. A Ticket that waits for a person asks a
// linked project; it then waits in Backlog (no intent, no claim) until the
// ask ends. The ask is made once: the same id over the same link is the same
// ask, however often the command is repeated.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import {
  atRev,
  type By,
  changedTx,
  logTx,
  type Post,
  requestTx,
  type Ticket,
  ticketTx,
} from "./work.ts";
import { type Ask, getAsk, holdName, openAsk } from "./work-ask.ts";
import { checkPreviousSent, copyThreadTx } from "./work-ask-chain.ts";
import { withdrawTx } from "./work-ask-end.ts";
import { enqueueAsk } from "./work-ask-outbox.ts";
import { noteObjectionTx } from "./work-ask-rounds.ts";
import { inbound, linkActive, outActive, outbound } from "./work-delegate.ts";
import { retireTx } from "./work-dispatch.ts";
import { lineTx } from "./work-run-end.ts";
import { rule, senderTx } from "./work-sender.ts";

/** An ask to send. */
export interface NewAsk {
  /** Made by the caller once per ask: a repeat of the command carries the same one. */
  id: string;
  /** The link to the asked project. */
  link: string;
  /** The Ticket's revision the caller read. */
  revision: number;
  title: string;
  text: string;
  /** The earlier ask of this Ticket to the same project that this one objects to. */
  previous?: string | null;
}

const notFound = () => new StoreError({ kind: "not_found" });

/** The ask `a.id` again, when it is the same ask of Ticket `ticket`. */
function sameAsk(tx: Database, ticket: string, a: NewAsk): Ask | null {
  const old = getAsk(tx, a.link, a.id);
  if (old === null) return null;
  if (
    old.ticket_id !== ticket ||
    old.title !== a.title ||
    old.text !== a.text ||
    old.previous_ask !== (a.previous ?? null)
  ) {
    throw new StoreError({ kind: "idempotency_key_reused" });
  }
  return old;
}

// Only a Ticket that waits for a person asks: Backlog, Ready, or Review with no Run on it.
const ASKS_FROM = new Set(["backlog", "ready", "review"]);

/** Whether a Run holds Ticket `ticket` now. */
function runLive(tx: Database, ticket: string): boolean {
  return (
    tx
      .query<{ n: number }, [string]>(
        "SELECT 1 AS n FROM work_runs WHERE ticket_id=?1 AND state='claimed' LIMIT 1",
      )
      .get(ticket) !== null
  );
}

/** Why Ticket `t` may not ask because of its Request or a delegation; null when it may. */
function askBlockTx(tx: Database, t: { id: string; request_id: string }): string | null {
  const r = requestTx(tx, t.request_id);
  if (r === null) throw notFound();
  if ((r.state !== "shaping" && r.state !== "building") || r.cancel_pending) {
    return `A Ticket asks while its Request is in Shaping or Building; ${r.code} is in ${r.state}.`;
  }
  const out = outbound(tx, t.id);
  if (inbound(tx, t.request_id) !== null || (out !== null && outActive(out))) {
    return "A delegated Ticket does not ask another project.";
  }
  return null;
}

/** Whether Ticket `t` may ask now: its state with no live Run, its Request and its delegation. */
export function workAskAllowed(
  db: ProjectDb,
  t: { id: string; request_id: string; state: string },
): boolean {
  return read(db, (c) => ASKS_FROM.has(t.state) && !runLive(c, t.id) && askBlockTx(c, t) === null);
}

/**
 * Ticket `ticket` asks the project over `a.link`. The same ask again (the
 * same id, link, Ticket and words) answers with the ask made then and
 * changes nothing. A Ticket asks only in Backlog, Ready or Review with no Run
 * on it (never Running, in the Queue, done or dropped), and only over an active link; one ask at a time.
 */
export function workSendAsk(db: ProjectDb, ticket: string, a: NewAsk, by: By, post: Post): Ask {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const t = ticketTx(tx, ticket);
      if (t === null) throw notFound();
      senderTx(tx, db.projectId, t.chat_id, by, t.request_seq);
      return sendAskTx(db, tx, t, a, by, post, false);
    }),
  );
}

/**
 * The rules and the writes of an ask of Ticket `t`, in the caller's
 * transaction (who may send it is checked there). `fromRun`: the ask is the
 * end of the Ticket's own Run, which still holds the Ticket (Running); that
 * Run is retired here, and the Ticket's revision is the one the Run read.
 */
export function sendAskTx(
  db: ProjectDb,
  tx: Database,
  t: Ticket,
  a: NewAsk,
  by: By,
  post: Post,
  fromRun: boolean,
): Ask {
  const again = sameAsk(tx, t.id, a);
  if (again !== null) return again;
  if (!fromRun) atRev(t.rev, a.revision);
  if (t.title.trim() === "" || a.title.trim() === "" || a.text.trim() === "")
    throw rule("An ask needs a title and words.");
  if (!fromRun && !ASKS_FROM.has(t.state)) {
    throw rule(`A Ticket does not ask another project while it is ${t.state}.`);
  }
  if (!fromRun && runLive(tx, t.id)) {
    throw rule("A Ticket does not ask another project while a Run is on it.");
  }
  const blocked = askBlockTx(tx, t);
  if (blocked !== null) throw rule(blocked);
  if (openAsk(tx, t.id) !== null) {
    throw rule("This Ticket waits for an ask already. Withdraw it or wait for its end.");
  }
  if (!linkActive(tx, a.link)) throw rule("Only a project with an active link can be asked.");
  const name = tx
    .query<{ name: string }, [string]>("SELECT name FROM principals WHERE id=?1")
    .get(by.actor)?.name;
  if (name === undefined) throw notFound();
  const previous = a.previous ?? null;
  if (previous !== null) checkPreviousSent(tx, a.link, t.id, previous);
  tx.query(
    `INSERT INTO work_asks(link_id,id,ticket_id,title,text,asker,asker_name,created_at,updated_at,
            previous_ask) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8,?9)`,
  ).run(a.link, a.id, t.id, a.title, a.text, by.actor, name, by.now, previous);
  // The new thread starts with the old one, so both sides read the whole history.
  if (previous !== null) {
    copyThreadTx(tx, a.link, previous, a.id);
    // An objection after an answer without work closes a round of the chain.
    noteObjectionTx(tx, a.link, a.id, a.text, by.now);
  }
  // It waits in Backlog like a Ticket with an open blocker: no intent is left to claim.
  // A wait for a person (the failed-run limit) stays: the ask's end does not lift it.
  retireTx(tx, t.id, by.now);
  tx.query("UPDATE work_tickets SET state='backlog', rev=rev+1, updated_at=?2 WHERE id=?1").run(
    t.id,
    by.now,
  );
  enqueueAsk(
    tx,
    a.link,
    a.id,
    "out",
    {
      kind: "offer",
      title: a.title,
      text: a.text,
      asker: name,
      ticket_name: `${t.code}#${t.n}`,
      ticket_title: t.title,
      ...(previous === null ? {} : { previous }),
    },
    by.now,
  );
  const made = getAsk(tx, a.link, a.id);
  if (made === null) throw notFound();
  const line = lineTx(db, tx, post, null, [...post.msg.body].length);
  const why = `Asked ${holdName(tx, made)}: ${a.title}`;
  logTx(tx, "ticket", t.id, t.rev + 1, "ask", by.actor, [t.state, "backlog"], why, line, by.now);
  changedTx(tx, "ticket", t.id, t.chat_id, "backlog", t.rev + 1, by.now);
  return made;
}

/** Ticket `ticket` takes its open ask back: the Request over there is cancelled, and the Ticket is Ready when nothing else holds it. */
export function workWithdrawAsk(
  db: ProjectDb,
  ticket: string,
  revision: number,
  by: By,
  post: Post,
): Ask {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const t = ticketTx(tx, ticket);
      if (t === null) throw notFound();
      senderTx(tx, db.projectId, t.chat_id, by, t.request_seq);
      atRev(t.rev, revision);
      const a = openAsk(tx, t.id);
      if (a === null) throw rule("This Ticket has no open ask.");
      withdrawTx(db, tx, a, by, post, true);
      const out = getAsk(tx, a.link_id, a.id);
      if (out === null) throw notFound();
      return out;
    }),
  );
}
