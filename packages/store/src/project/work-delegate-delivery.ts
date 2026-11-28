/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Delivering delegation events and what a refusal or a cancel does
// (hitmeup-store project/work_delegate/delivery.rs): retiring a peer's
// Tickets, cancel notices, the reasons an offer or an admission is refused,
// and the outbox's send and acknowledgement.

import type { Database } from "bun:sqlite";
import { delegation, oneLine } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { isKind, StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { type By, type Post, requestTx, ticketTx } from "./work.ts";
import {
  changed,
  type Delegation,
  enqueue,
  getDelegation,
  inbound,
  type Mapping,
  mappingCurrent,
  peerMap,
} from "./work-delegate.ts";
import { type Incoming, requestEvent } from "./work-delegate-inbound.ts";
import { cancelOrigin } from "./work-delegate-outbound.ts";
import { retireTx } from "./work-dispatch.ts";
import { senderTx } from "./work-sender.ts";
import { retireShape } from "./work-shape.ts";

export function retirePeer(c: Database, d: Delegation, now: number): void {
  retirePeerExcept(c, d, null, now);
}

/** Supersede the open Tickets of delegation `d`'s Request (all but `except`), and cancel the Request. */
function retirePeerExcept(c: Database, d: Delegation, except: string | null, now: number): void {
  const id = d.request_id;
  if (id === null) return;
  const by: By = { actor: d.actor, role: null, now };
  const ids = c
    .query<{ id: string }, [string]>(
      "SELECT id FROM work_tickets WHERE request_id=?1 AND state NOT IN ('done','cancelled','superseded')",
    )
    .all(id);
  for (const { id: t } of ids) {
    if (t === except) continue;
    const old = ticketTx(c, t);
    if (old === null) throw new StoreError({ kind: "not_found" });
    retireTx(c, t, now);
    c.query(
      "UPDATE work_tickets SET state='superseded',holder=NULL,waits=NULL,rev=rev+1,updated_at=?2 WHERE id=?1",
    ).run(t, now);
    changed(c, old, "superseded", by, "delegation_retired", null, null);
  }
  retireShape(c, id);
  const r = requestTx(c, id);
  if (r !== null && r.state !== "cancelled") {
    c.query("UPDATE work_requests SET state='cancelled',rev=rev+1,updated_at=?2 WHERE id=?1").run(
      id,
      now,
    );
    requestEvent(c, id, r.chat_id, r.rev + 1, r.state, "cancelled", by, "delegation_retired", null);
  }
}

const OFFER_ROWS = `link_id=?1 AND delegation_id=?2 AND direction='out' AND generation=?3
        AND json_extract(event,'$.event.kind')='offer'`;

/**
 * Skip an offer that nobody sent. If a send may have happened, only the
 * cancel needs delivery now. A peer records a cancel even before it sees an
 * offer.
 */
export function cancelNotice(c: Database, d: Delegation, now: number): void {
  const sent = c
    .query<{ x: number }, [string, string, number]>(
      `SELECT EXISTS(SELECT 1 FROM work_peer_outbox WHERE ${OFFER_ROWS} AND asked_at IS NOT NULL) AS x`,
    )
    .get(d.link_id, d.id, d.generation)?.x;
  c.query(`UPDATE work_peer_outbox SET sent_at=?4 WHERE ${OFFER_ROWS} AND sent_at IS NULL`).run(
    d.link_id,
    d.id,
    d.generation,
    now,
  );
  if (sent === 1) enqueue(c, d, '{"kind":"cancel"}', now);
}

/** A reason as a peer is told it: one line, at most NOTE_MAX characters. */
export function reason(text: string): string {
  const value = [...oneLine(text)].slice(0, delegation.NOTE_MAX).join("");
  return value.trim() === "" ? "No reason given." : value;
}

/** Why offer `e` is refused here, if it is. */
export function offerRefusal(c: Database, project: string, e: Incoming): string | null {
  const cancelled = c
    .query<{ x: number }, [string, string, number]>(
      "SELECT EXISTS(SELECT 1 FROM work_peer_cancels WHERE link_id=?1 AND id=?2 AND generation=?3) AS x",
    )
    .get(e.link, e.id, e.generation)?.x;
  if (cancelled === 1) return "This generation was cancelled.";
  const mapping = peerMap(c, e.link, e.mapping);
  if (mapping === null) return "This peer has no repository mapping for the offer.";
  if (!mappingCurrent(c, mapping))
    return "The peer repository mapping is stale. Set it again and offer again.";
  if (!usableGroup(c, project, mapping.chat_id)) {
    return "The mapped group has been archived. Set the mapping again and offer again.";
  }
  const prior = getDelegation(c, e.link, e.id, "in");
  if (prior !== null && prior.generation < e.generation) {
    if (
      prior.ticket_id !== e.ticket ||
      prior.mapping !== e.mapping ||
      prior.expected_base !== e.base ||
      prior.generation + 1 !== e.generation
    ) {
      return "The new offer does not extend this delegation.";
    }
    if (!mappingMatches(mapping, prior))
      return "The peer repository mapping changed. Ask the origin to offer again.";
  }
  return null;
}

function usableGroup(c: Database, project: string, chat: string): boolean {
  if (chat === project) return true;
  return (
    c
      .query<{ x: number }, [string]>(
        "SELECT EXISTS(SELECT 1 FROM groups WHERE id=?1 AND archived_at IS NULL) AS x",
      )
      .get(chat)?.x === 1
  );
}

const mappingMatches = (m: Mapping, d: Delegation) =>
  m.rev === d.map_rev && m.repo === d.repo && m.url === d.url && m.branch === d.branch;

/** Why admitting `d` is refused now, if it is. */
export function admissionRefusal(c: Database, project: string, d: Delegation): string | null {
  const m = peerMap(c, d.link_id, d.mapping);
  if (
    m !== null &&
    mappingMatches(m, d) &&
    mappingCurrent(c, m) &&
    usableGroup(c, project, m.chat_id)
  )
    return null;
  return "The peer repository mapping changed. Ask the origin to offer again.";
}

/** A delegated Ticket edited at the origin: its delegation ends. */
export function endEdited(c: Database, d: Delegation, now: number): void {
  cancelNotice(c, d, now);
  c.query(
    "UPDATE work_delegations SET state='cancelled',updated_at=?3 WHERE id=?1 AND link_id=?2 AND direction='out'",
  ).run(d.id, d.link_id, now);
}

/** The peer cancelled its Ticket `ticket` (or, with none, its Request `req`): the origin is told. */
export function cancelPeer(c: Database, req: string, ticket: string | null, now: number): void {
  const d = inbound(c, req);
  if (d === null || ["cancelled", "revoked", "refused"].includes(d.state)) return;
  const why =
    ticket !== null ? "The peer cancelled its Ticket." : "The peer cancelled its Request.";
  if (ticket !== null) retirePeerExcept(c, d, ticket, now);
  refusePeer(c, d, why, now);
}

/** Refuse delegation `d` in to its origin for `why`. */
export function refusePeer(c: Database, d: Delegation, why: string, now: number): void {
  c.query(
    `UPDATE work_peer_outbox SET sent_at=?4 WHERE link_id=?1 AND delegation_id=?2 AND direction='in'
          AND generation=?3 AND sent_at IS NULL`,
  ).run(d.link_id, d.id, d.generation, now);
  const event =
    c
      .query<{ j: string }, [string]>("SELECT json_object('kind','refused','reason',?1) AS j")
      .get(why)?.j ?? "";
  enqueue(c, d, event, now);
  c.query(
    `UPDATE work_delegations SET state='refused',local_ticket=NULL,artifact=NULL,peer_reason=?3,updated_at=?4
        WHERE link_id=?1 AND id=?2 AND direction='in'`,
  ).run(d.link_id, d.id, why, now);
}

/** Save that the send can have reached the peer before touching the network. */
export function workPeerStart(db: ProjectDb, seq: number, now: number): boolean {
  return write(
    db,
    (c) =>
      c
        .query(
          `UPDATE work_peer_outbox SET asked_at=?2,next_at=?2+5000
             WHERE seq=?1 AND next_at<=?2 AND sent_at IS NULL`,
        )
        .run(seq, now).changes !== 0,
  );
}

/** The peer answered outbox entry `seq` (`outcome`, and `why`); whether the board changed. */
export function workPeerAck(
  db: ProjectDb,
  seq: number,
  now: number,
  outcome: string,
  why: string | null,
  post: Post | null,
): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const op = tx
        .query<
          { link_id: string; delegation_id: string; generation: number; kind: string },
          [number]
        >(
          `SELECT link_id,delegation_id,generation,json_extract(event,'$.event.kind') AS kind
                FROM work_peer_outbox WHERE seq=?1 AND direction='out'`,
        )
        .get(seq);
      tx.query("UPDATE work_peer_outbox SET sent_at=?2 WHERE seq=?1 AND sent_at IS NULL").run(
        seq,
        now,
      );
      if (op === null || op.kind !== "offer" || (outcome !== "refused" && outcome !== "late"))
        return false;
      tx.query(
        `UPDATE work_peer_outbox SET sent_at=?4 WHERE link_id=?1 AND delegation_id=?2
                    AND generation=?3 AND direction='out' AND sent_at IS NULL AND json_extract(event,'$.event.kind')='cancel'`,
      ).run(op.link_id, op.delegation_id, op.generation, now);
      const d = getDelegation(tx, op.link_id, op.delegation_id, "out");
      if (d === null || d.generation !== op.generation || d.state !== "offered") return false;
      return peerRefused(db, tx, d, why ?? "The peer no longer accepts this offer.", post, now);
    }),
  );
}

/** The peer refused delegation `d` out: its Ticket comes back here. Whether it did. */
export function peerRefused(
  db: ProjectDb,
  tx: Database,
  d: Delegation,
  said: string,
  post: Post | null,
  now: number,
): boolean {
  const t = d.local_ticket === null ? null : ticketTx(tx, d.local_ticket);
  if (t === null) return false;
  const by: By = { actor: d.actor, role: null, now };
  let line: Post | null = null;
  if (
    post !== null &&
    post.msg.sender_id === d.actor &&
    post.msg.chat_id === t.chat_id &&
    post.msg.thread_id === t.thread_id
  ) {
    try {
      senderTx(tx, db.projectId, t.chat_id, by, t.request_seq);
      line = post;
    } catch (e) {
      if (!isKind(e, "forbidden") && !isKind(e, "work_rule")) throw e;
    }
  }
  const why = reason(said);
  cancelOrigin(db, tx, d, t, by, line, "refused", why);
  tx.query(
    "UPDATE work_delegations SET peer_reason=?3 WHERE id=?1 AND link_id=?2 AND direction='out'",
  ).run(d.id, d.link_id, why);
  return true;
}
