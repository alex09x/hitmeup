/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a person decides when the round limit stopped a conversation (xtalk, no
// Rust reference). The decision is made in the asking project, on the Ticket
// that waits: it accepts the answer of the asked project (the ask ends
// `answered` with that project's last words, the Ticket is released, and the
// asked project is told the ask is over), or it orders the work (the asked
// project's planner makes a plan and may neither ask nor answer again). Both
// sides show the stopped conversation until it is decided.

import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { atRev, type By, changedTx, logTx, type Post, requestTx, ticketTx } from "./work.ts";
import { type Ask, getAsk, holdName, openAsk, originOf, originOfAsk } from "./work-ask.ts";
import { endAskTx } from "./work-ask-end.ts";
import { cancelJobsTx } from "./work-ask-job-state.ts";
import { enqueueAsk } from "./work-ask-outbox.ts";
import { type Chain, type Decision, decideTx, undecidedTx } from "./work-ask-rounds.ts";
import { lineTx } from "./work-run-end.ts";
import { rule, senderTx } from "./work-sender.ts";

const notFound = () => new StoreError({ kind: "not_found" });

/** A conversation that stopped at the round limit and waits for a decision, as one side sees it. */
export interface Stop {
  link_id: string;
  ask_id: string;
  /** The Ticket that waits (asking side), or the Request that came in by the ask (asked side). */
  ticket_id: string | null;
  request_id: string | null;
  chain: Chain;
}

/** The stop that holds Ticket `ticket` through its open ask; null when none. */
export function workAskStopOfTicket(db: ProjectDb, ticket: string): Stop | null {
  return read(db, (c) => {
    const a = openAsk(c, ticket);
    const chain = a === null ? null : undecidedTx(c, a.link_id, a.id);
    if (a === null || chain === null) return null;
    return { link_id: a.link_id, ask_id: a.id, ticket_id: ticket, request_id: null, chain };
  });
}

/** The stop of the ask Request `request` came in by, while the Request is open; null when none. */
export function workAskStopOfRequest(db: ProjectDb, request: string): Stop | null {
  return read(db, (c) => {
    const o = originOf(c, request);
    const r = requestTx(c, request);
    if (o === null || r === null || r.state === "done" || r.state === "cancelled") return null;
    const chain = undecidedTx(c, o.link_id, o.ask_id);
    if (chain === null) return null;
    return { link_id: o.link_id, ask_id: o.ask_id, ticket_id: null, request_id: request, chain };
  });
}

const GONE = "This conversation did not stop at the round limit, or it was decided already.";

/**
 * A person of the asking project decides Ticket `ticket`'s stopped conversation
 * (at the Ticket's revision `revision`): `accept` ends the ask `answered` with
 * the asked project's last words and releases the Ticket; `work` orders the
 * asked project to do the work, and the Ticket keeps waiting for it.
 */
export function workDecideAsk(
  db: ProjectDb,
  ticket: string,
  decision: Decision,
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
      const chain = undecidedTx(tx, a.link_id, a.id);
      if (chain === null || !decideTx(tx, a.link_id, a.id, decision, by.now)) throw rule(GONE);
      cancelJobsTx(tx, a.link_id, a.id, "a person decided", by.now);
      if (decision === "accept") {
        // The asked project is told the ask is over, as when it is taken back.
        enqueueAsk(tx, a.link_id, a.id, "out", { kind: "withdraw" }, by.now);
        const text = chain.asked_answer;
        if (text === null)
          throw rule("The asked project gave no answer to accept: order the work.");
        endAskTx(db, tx, a, "answered", JSON.stringify({ text }), by, post, true);
      } else {
        enqueueAsk(tx, a.link_id, a.id, "out", { kind: "order" }, by.now);
        tx.query("UPDATE work_tickets SET rev=rev+1, updated_at=?2 WHERE id=?1").run(t.id, by.now);
        const line = lineTx(db, tx, post, null, [...post.msg.body].length);
        const why = `Ordered ${holdName(tx, a)} to do the work: its planner plans, no more questions.`;
        logTx(
          tx,
          "ticket",
          t.id,
          t.rev + 1,
          "ask_order",
          by.actor,
          [t.state, t.state],
          why,
          line,
          by.now,
        );
        changedTx(tx, "ticket", t.id, t.chat_id, t.state, t.rev + 1, by.now);
      }
      const out = getAsk(tx, a.link_id, a.id);
      if (out === null) throw notFound();
      return out;
    }),
  );
}

/**
 * The asking project ordered the work on ask `ask` over `link`: the planner
 * here plans and may neither ask nor answer without work. Whether anything
 * changed (the same order again changes nothing).
 */
export function workReceiveAskOrder(
  db: ProjectDb,
  link: string,
  ask: string,
  now: number,
): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const o = originOfAsk(tx, link, ask);
      if (o === null) throw notFound();
      if (!decideTx(tx, link, ask, "work", now)) return false;
      const r = requestTx(tx, o.request_id);
      if (r === null || r.state === "done" || r.state === "cancelled") return true;
      tx.query("UPDATE work_requests SET rev=rev+1,updated_at=?2 WHERE id=?1").run(r.id, now);
      const note = "The asking project ordered the work: plan it, with no more questions.";
      logTx(
        tx,
        "request",
        r.id,
        r.rev + 1,
        "ask_order",
        r.created_by,
        [r.state, r.state],
        note,
        null,
        now,
      );
      changedTx(tx, "request", r.id, r.chat_id, r.state, r.rev + 1, now);
      return true;
    }),
  );
}
