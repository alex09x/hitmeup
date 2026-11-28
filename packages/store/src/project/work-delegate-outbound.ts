/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Delegating a Ticket to a peer (hitmeup-store
// project/work_delegate/outbound.rs): the offer, its cancel, the return of
// a candidate for a fix, and the outbox entries due to be sent.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { atRev, type By, type Post, requestTx, type Ticket, ticketTx } from "./work.ts";
import { blocked, pending } from "./work-comments.ts";
import {
  changed,
  type Delegation,
  enqueue,
  getDelegation,
  linkActive,
  mappingCurrent,
  outActive,
  outbound,
  peerMap,
} from "./work-delegate.ts";
import { cancelNotice } from "./work-delegate-delivery.ts";
import { openTx, retireTx } from "./work-dispatch.ts";
import { lineTx } from "./work-run-end.ts";
import { rule, senderTx } from "./work-sender.ts";
import { adminTx, profileTx } from "./work-setup.ts";

export interface Offer {
  id: string;
  link: string;
  mapping: string;
  base: string;
  brief: string;
  revision: number;
  max_wire_bytes: number;
}

export interface PeerOutbox {
  seq: number;
  link: string;
  body: string;
}

const notFound = () => new StoreError({ kind: "not_found" });

/** The offer `id` over `link` again, when it is the same offer of Ticket `t`. */
function offerAgain(
  db: ProjectDb,
  c: Database,
  t: Ticket,
  link: string,
  id: string,
  revision: number,
  mapping: string,
  base: string,
  by: By,
): Delegation | null {
  const d = getDelegation(c, link, id, "out");
  if (d === null) return null;
  if (
    d.local_ticket !== t.id ||
    d.offer_rev !== revision ||
    d.mapping !== mapping ||
    d.expected_base !== base
  ) {
    throw new StoreError({ kind: "idempotency_key_reused" });
  }
  senderTx(c, db.projectId, t.chat_id, by, t.request_seq);
  return d;
}

export function workOfferAgain(
  db: ProjectDb,
  t: Ticket,
  link: string,
  id: string,
  revision: number,
  mapping: string,
  base: string,
  by: By,
): Delegation | null {
  return read(db, (c) => {
    adminTx(c, by.actor);
    return offerAgain(db, c, t, link, id, revision, mapping, base, by);
  });
}

/** Offer Ticket `ticket` to a peer as `offer` says. */
export function workOffer(
  db: ProjectDb,
  ticket: string,
  offer: Offer,
  by: By,
  post: Post,
): Delegation {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by.actor);
      const t = ticketTx(tx, ticket);
      if (t === null) throw notFound();
      const r = requestTx(tx, t.request_id);
      if (r === null) throw notFound();
      const again = offerAgain(
        db,
        tx,
        t,
        offer.link,
        offer.id,
        offer.revision,
        offer.mapping,
        offer.base,
        by,
      );
      if (again !== null) return again;
      atRev(t.rev, offer.revision);
      if (pending(tx, t.id) || blocked(tx, t.id)) {
        throw rule("Resolve the local comment return before delegating this Ticket.");
      }
      senderTx(tx, db.projectId, t.chat_id, by, t.request_seq);
      const active = outbound(tx, ticket);
      if (
        t.state !== "ready" ||
        t.waits !== null ||
        t.holder !== null ||
        r.origin !== null ||
        r.state !== "building" ||
        r.cancel_pending ||
        (active !== null && outActive(active))
      ) {
        throw rule("Only free, Ready work of this project can be delegated.");
      }
      const m = peerMap(tx, offer.link, offer.mapping);
      if (m === null) throw rule("Set a local mapping for this link first.");
      const profile = t.profile;
      if (profile === null) throw rule("This Ticket needs an origin check profile.");
      if (!mappingCurrent(tx, m) || profileTx(tx, profile)?.repo !== m.repo) {
        throw rule("The Ticket's profile must use the mapped repository.");
      }
      tx.query(
        `INSERT INTO work_delegations(id,link_id,direction,generation,ticket_id,ticket_rev,local_ticket,
                mapping,repo,url,branch,expected_base,profile,actor,state,brief,updated_at,map_rev,offer_rev)
                VALUES(?1,?2,'out',1,?3,?4,?3,?5,?6,?7,?8,?9,?10,?11,'offered',?12,?13,?14,?4)`,
      ).run(
        offer.id,
        offer.link,
        t.id,
        t.rev,
        m.name,
        m.repo,
        m.url,
        m.branch,
        offer.base,
        profile,
        by.actor,
        offer.brief,
        by.now,
        m.rev,
      );
      const d = getDelegation(tx, offer.link, offer.id, "out");
      if (d === null) throw notFound();
      publishOffer(tx, d, db.projectId, offer.max_wire_bytes, by.now);
      away(db, tx, t, by, post, "delegated");
      return d;
    }),
  );
}

/** Cancel Ticket `ticket`'s active delegation. */
export function workDelegationCancel(
  db: ProjectDb,
  ticket: string,
  revision: number,
  by: By,
  post: Post,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by.actor);
      const t = ticketTx(tx, ticket);
      if (t === null) throw notFound();
      atRev(t.rev, revision);
      senderTx(tx, db.projectId, t.chat_id, by, t.request_seq);
      const d = outbound(tx, ticket);
      if (d === null || !outActive(d)) throw rule("This Ticket has no active delegation.");
      cancelOrigin(db, tx, d, t, by, post, "cancelled", null);
    }),
  );
}

/** Return Ticket `ticket`'s delegated candidate to the peer for a fix, with `feedback`. */
export function workDelegationReturn(
  db: ProjectDb,
  ticket: string,
  revision: number,
  feedback: string,
  maxWireBytes: number,
  by: By,
  post: Post,
): Delegation {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by.actor);
      const t = ticketTx(tx, ticket);
      if (t === null) throw notFound();
      atRev(t.rev, revision);
      senderTx(tx, db.projectId, t.chat_id, by, t.request_seq);
      const old = outbound(tx, ticket);
      if (old === null || old.state !== "returned" || old.artifact === null) {
        throw rule("Return an active delegated candidate for a fix.");
      }
      if (
        !(t.state === "review" || (t.state === "ready" && t.failed_runs > 0)) ||
        !linkActive(tx, old.link_id)
      ) {
        throw rule(
          "Return a candidate in Review or after a failed origin check, over an active link.",
        );
      }
      enqueue(tx, old, '{"kind":"cancel"}', by.now);
      tx.query(
        `UPDATE work_delegations SET generation=generation+1,ticket_rev=?4,state='offered',
                brief=json_set(brief,'$.feedback',?5,'$.previous',json(artifact)),artifact=NULL,updated_at=?3
                WHERE link_id=?1 AND id=?2 AND direction='out'`,
      ).run(old.link_id, old.id, by.now, t.rev, feedback);
      const d = getDelegation(tx, old.link_id, old.id, "out");
      if (d === null) throw notFound();
      publishOffer(tx, d, db.projectId, maxWireBytes, by.now);
      away(db, tx, t, by, post, "delegation_return");
      return d;
    }),
  );
}

/** The outbox entries due by `now` over active links, one in flight per delegation and direction. */
export function workPeerDue(db: ProjectDb, now: number): PeerOutbox[] {
  return read(db, (c) =>
    c
      .query<PeerOutbox, [number]>(
        `SELECT o.seq AS seq,o.link_id AS link,o.event AS body FROM work_peer_outbox o
                JOIN links l ON l.id=o.link_id AND l.state='active'
                WHERE o.sent_at IS NULL AND o.next_at<=?1 AND NOT EXISTS(
                    SELECT 1 FROM work_peer_outbox p WHERE p.link_id=o.link_id AND p.delegation_id=o.delegation_id
                    AND p.direction=o.direction AND p.sent_at IS NULL AND p.seq<o.seq)
                ORDER BY o.seq LIMIT 32`,
      )
      .all(now),
  );
}

/** Queue the offer of `d`; a signed offer larger than `max` bytes is refused. */
function publishOffer(c: Database, d: Delegation, from: string, max: number, now: number): void {
  const event =
    c
      .query<{ j: string }, [string, number]>(
        "SELECT json_object('kind','offer','brief',json(?1),'mapping_rev',?2) AS j",
      )
      .get(d.brief, d.map_rev)?.j ?? "";
  enqueue(c, d, event, now);
  const bytes = c
    .query<{ n: number }, [string]>(
      `SELECT length(CAST(json_set(o.event,'$.from',?1,'$.to',l.peer_project_id,
            '$.link',l.peer_link_id,'$.op',o.seq) AS BLOB)) AS n
          FROM work_peer_outbox o JOIN links l ON l.id=o.link_id WHERE o.seq=last_insert_rowid()`,
    )
    .get(from)?.n;
  if (bytes === undefined)
    throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
  if (bytes > max) throw rule(`A signed delegation offer must be at most ${max} bytes.`);
}

/** Ticket `t` goes to the peer: no local Run holds it, and it starts over. */
function away(db: ProjectDb, tx: Database, t: Ticket, by: By, post: Post, op: string): void {
  retireTx(tx, t.id, by.now);
  tx.query(
    `UPDATE work_tickets SET state='ready',purpose='build',holder=NULL,waits=NULL,
        candidate_id=NULL,accepted_candidate_id=NULL,fix_source_id=NULL,failed_runs=0,rev=rev+1,updated_at=?2 WHERE id=?1`,
  ).run(t.id, by.now);
  const line = lineTx(db, tx, post, null, [...post.msg.body].length);
  changed(tx, t, "ready", by, op, null, line);
}

/** Delegation `d` out ends (`state`): Ticket `t` is Ready here again, with a fresh intent. */
export function cancelOrigin(
  db: ProjectDb,
  tx: Database,
  d: Delegation,
  t: Ticket,
  by: By,
  post: Post | null,
  state: string,
  note: string | null,
): void {
  tx.query(
    "UPDATE work_delegations SET state=?3,updated_at=?4 WHERE link_id=?1 AND id=?2 AND direction='out'",
  ).run(d.link_id, d.id, state, by.now);
  if (state === "cancelled") cancelNotice(tx, d, by.now);
  retireTx(tx, t.id, by.now);
  tx.query(
    `UPDATE work_tickets SET state='ready',purpose='build',waits=NULL,holder=NULL,failed_runs=0,
        candidate_id=NULL,accepted_candidate_id=NULL,fix_source_id=NULL,rev=rev+1,updated_at=?2 WHERE id=?1`,
  ).run(t.id, by.now);
  openTx(tx, t.id, t.rev + 1, "build", by.now);
  const line = post === null ? null : lineTx(db, tx, post, null, [...post.msg.body].length);
  changed(
    tx,
    t,
    "ready",
    by,
    state === "refused" ? "delegation_refused" : "delegation_cancel",
    note,
    line,
  );
}
