/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How an ask out ends and what its Ticket does then: the Ticket waited in
// Backlog (the hold, as for an open blocker) and is Ready again when nothing
// else holds it. An ask ends by the peer's word (`done`, `cancelled`), by its
// own project (`withdrawn`) or with its link (`revoked`).

import type { Database } from "bun:sqlite";
import { isKind } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import { type By, changedTx, logTx, type Post, requestTx, type Ticket, ticketTx } from "./work.ts";
import { type Ask, getAsk, holdName, openAsk } from "./work-ask.ts";
import { dropAskOutbox, enqueueAsk } from "./work-ask-outbox.ts";
import { noteAnswerTx, refuseIfReachedTx } from "./work-ask-rounds.ts";
import { hasEndedBlocker } from "./work-blocks.ts";
import { chainEndTx, chainMovedTx } from "./work-chain-lines.ts";
import { openTx } from "./work-dispatch.ts";
import { lineTx } from "./work-run-end.ts";
import { blockersTx, senderTx } from "./work-sender.ts";

/** The words a Ticket's line and journal give an ended ask. */
const ENDED: Record<string, string> = {
  done: "done",
  cancelled: "cancelled",
  answered: "answered",
  withdrawn: "withdrawn",
  revoked: "link revoked",
};

/** Whether Ticket `t`, in Backlog, may be Ready now: its Request builds and nothing else holds it. */
function promotable(tx: Database, t: Ticket): boolean {
  if (t.state !== "backlog") return false;
  const r = requestTx(tx, t.request_id);
  if (r === null || r.state !== "building" || r.cancel_pending) return false;
  return blockersTx(tx, t.id).every((b) => b.state === "done");
}

/** A line is written in the Ticket's thread only by a sender who may still write there. */
function usable(db: ProjectDb, tx: Database, t: Ticket, by: By, post: Post | null): Post | null {
  if (post === null || post.msg.thread_id !== t.thread_id) return null;
  try {
    senderTx(tx, db.projectId, t.chat_id, by, t.request_seq);
    return post;
  } catch (e) {
    if (!isKind(e, "forbidden") && !isKind(e, "work_rule")) throw e;
    return null;
  }
}

/**
 * Ask `a` ends with `outcome` (and `data`, JSON). With `release`, its Ticket
 * leaves the wait: it is Ready when nothing else holds it, else it stays in
 * Backlog. Without it, the caller moves the Ticket itself (a cancel).
 */
export function endAskTx(
  db: ProjectDb,
  tx: Database,
  a: Ask,
  outcome: string,
  data: string | null,
  by: By,
  post: Post | null,
  release: boolean,
): void {
  const closed = tx
    .query(
      `UPDATE work_asks SET outcome=?3, outcome_data=?4, updated_at=?5
        WHERE link_id=?1 AND id=?2 AND outcome IS NULL`,
    )
    .run(a.link_id, a.id, outcome, data, by.now);
  if (closed.changes === 0) return;
  // A chain ask holds no Ticket: its end is a line on its source card.
  if (a.ticket_id === null) {
    chainEndTx(db, tx, a, outcome, data, by, post);
    return;
  }
  const t = ticketTx(tx, a.ticket_id);
  if (!release || t === null || t.state !== "backlog") return;
  const ready = promotable(tx, t);
  const to = ready ? "ready" : "backlog";
  // A wait for a person that the ask found stays (no intent to claim until a person restarts it);
  // a blocker that ended without its work still needs a person.
  const paused = t.waits === "person";
  const waits = paused || (!ready && hasEndedBlocker(tx, t.id)) ? "person" : null;
  tx.query("UPDATE work_tickets SET state=?2, waits=?3, rev=rev+1, updated_at=?4 WHERE id=?1").run(
    t.id,
    to,
    waits,
    by.now,
  );
  if (ready && !paused) openTx(tx, t.id, t.rev + 1, t.purpose, by.now);
  const why = `Its ask to ${holdName(tx, a)} ended: ${ENDED[outcome] ?? outcome}.`;
  const written = usable(db, tx, t, by, post);
  const line =
    written === null
      ? null
      : lineTx(db, tx, written, `${t.code}#${t.n}: ${why}`, [...written.msg.body].length);
  logTx(tx, "ticket", t.id, t.rev + 1, "ask_end", by.actor, ["backlog", to], why, line, by.now);
  changedTx(tx, "ticket", t.id, t.chat_id, to, t.rev + 1, by.now);
}

/**
 * Ask `a` is taken back by its own project. The peer is told when it may
 * have seen the offer; an offer never tried is dropped.
 */
export function withdrawTx(
  db: ProjectDb,
  tx: Database,
  a: Ask,
  by: By,
  post: Post | null,
  release: boolean,
): void {
  const tried = tx
    .query<{ x: number }, [string, string]>(
      `SELECT EXISTS(SELECT 1 FROM work_ask_outbox WHERE link_id=?1 AND ask_id=?2
          AND direction='out' AND asked_at IS NOT NULL) AS x`,
    )
    .get(a.link_id, a.id)?.x;
  if (tried === 1) enqueueAsk(tx, a.link_id, a.id, "out", { kind: "withdraw" }, by.now);
  else dropAskOutbox(tx, a.link_id, a.id, "out", by.now);
  endAskTx(db, tx, a, "withdrawn", null, by, post, release);
}

/** Ticket `ticket` is cancelled or superseded: an ask it holds is withdrawn with it. */
export function withdrawOfTicket(db: ProjectDb, tx: Database, ticket: string, by: By): void {
  const a = openAsk(tx, ticket);
  if (a !== null) withdrawTx(db, tx, a, by, null, false);
}

/** Inside the revoke of link `link`: every open ask over it ends, and what came in has nowhere to answer. */
export function revokeAsks(db: ProjectDb, tx: Database, link: string, now: number): void {
  const open = tx
    .query<{ id: string }, [string]>(
      "SELECT id FROM work_asks WHERE link_id=?1 AND outcome IS NULL ORDER BY created_at, id",
    )
    .all(link);
  for (const { id } of open) {
    const a = getAsk(tx, link, id);
    if (a === null) continue;
    endAskTx(db, tx, a, "revoked", null, { actor: a.asker, role: null, now }, null, true);
  }
  tx.query("UPDATE work_ask_origins SET undeliverable=1 WHERE link_id=?1").run(link);
  dropAskOutbox(tx, link, null, null, now);
}

/** The `text` of the JSON data of an `answered` end; empty when it has none. */
export function answerText(data: string | null): string {
  if (data === null) return "";
  try {
    const v: unknown = JSON.parse(data);
    const t = (v as { text?: unknown } | null)?.text;
    return typeof t === "string" ? t : "";
  } catch {
    return "";
  }
}

/** What the asked project tells the asking one: its Request's code and state, and how it ended. */
export interface AskUpdate {
  link: string;
  id: string;
  /** The peer's Request code. */
  request: string | null;
  /** The state of that Request. */
  state: string | null;
  /** `done`, `cancelled` or `answered`: the end. */
  outcome: string | null;
  /** JSON of the end: the landed commits, the last note, or the answer's `text`. */
  data: string | null;
  /** The peer's number of this operation, when it came from the peer: one already applied, or an older one, changes nothing. */
  op?: number | null;
}

/** The peer's update of ask `u.id` arrives; whether anything changed. A repeat changes nothing. */
export function applyAskUpdate(
  db: ProjectDb,
  tx: Database,
  u: AskUpdate,
  post: Post | null,
  now: number,
): boolean {
  const a = getAsk(tx, u.link, u.id);
  if (a === null || a.outcome !== null) return false;
  if (u.outcome !== null && !["done", "cancelled", "answered"].includes(u.outcome)) return false;
  // After the round limit no answer without work is accepted on the chain.
  if (u.outcome === "answered") refuseIfReachedTx(tx, a.link_id, a.id);
  if (u.op !== undefined && u.op !== null) {
    // Written in the transaction of the state itself.
    const seen = tx
      .query<{ op: number }, [string, string]>(
        "SELECT peer_op AS op FROM work_asks WHERE link_id=?1 AND id=?2",
      )
      .get(a.link_id, a.id);
    if (seen !== null && u.op <= seen.op) return false;
    tx.query("UPDATE work_asks SET peer_op=?3 WHERE link_id=?1 AND id=?2").run(
      a.link_id,
      a.id,
      u.op,
    );
  }
  const request = u.request ?? a.peer_request;
  const state = u.outcome ?? u.state ?? a.peer_state;
  let changed = request !== a.peer_request || state !== a.peer_state;
  if (changed) {
    tx.query(
      "UPDATE work_asks SET peer_request=?3, peer_state=?4, updated_at=?5 WHERE link_id=?1 AND id=?2",
    ).run(a.link_id, a.id, request, state, now);
  }
  if (u.outcome === "answered") noteAnswerTx(tx, a.link_id, a.id, answerText(u.data));
  if (u.outcome !== null) {
    const seen = { ...a, peer_request: request, peer_state: state };
    endAskTx(db, tx, seen, u.outcome, u.data, { actor: a.asker, role: null, now }, post, true);
    changed = true;
  } else if (changed && a.ticket_id === null) {
    chainMovedTx(tx, a, now);
  } else if (changed && a.ticket_id !== null) {
    // The board shows the peer's state: streams are told, the Ticket is not
    // changed (a person's edit of it is not made stale by the peer's move).
    const t = ticketTx(tx, a.ticket_id);
    if (t !== null) changedTx(tx, "ticket", t.id, t.chat_id, t.state, t.rev, now);
  }
  return changed;
}
