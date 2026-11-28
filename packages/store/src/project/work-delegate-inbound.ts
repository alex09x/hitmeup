/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Delegation events a peer sends here (hitmeup-store
// project/work_delegate/inbound.rs): an offer becomes a Request, a cancel
// retires it, and the peer's status, result or refusal moves the Ticket
// delegated from here. Every event is received once: a receipt answers a
// repeat.

import type { Database } from "bun:sqlite";
import { ulid } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { sameBytes } from "../ops.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { writeTx } from "./messages.ts";
import { atRev, type By, changedTx, logTx, type Post, requestTx, ticketTx } from "./work.ts";
import {
  changed,
  type Delegation,
  enqueue,
  getDelegation,
  linkActive,
  mappingCurrent,
  outActive,
  peerMap,
} from "./work-delegate.ts";
import {
  admissionRefusal,
  offerRefusal,
  peerRefused,
  refusePeer,
  retirePeer,
} from "./work-delegate-delivery.ts";
import { openTx } from "./work-dispatch.ts";
import { lineTx } from "./work-run-end.ts";
import { rule, senderTx } from "./work-sender.ts";
import { adminTx, profileTx } from "./work-setup.ts";

export interface Incoming {
  link: string;
  id: string;
  op: number;
  digest: Uint8Array;
  generation: number;
  ticket: string;
  revision: number;
  mapping: string;
  base: string;
  event: string;
  kind: string;
}

export interface Received {
  outcome: string;
  changed: boolean;
  reason: string | null;
}

export interface Admission {
  link: string;
  id: string;
  generation: number;
  if_rev: number;
  profile: string;
  /** A one-Ticket admission: the new Ticket's id and the root line of its thread. */
  single: { id: string; root: Post } | null;
}

const notFound = () => new StoreError({ kind: "not_found" });

/** The text values of `row`, as Rust reads them: a NULL is an error. */
function texts<K extends string>(row: Record<K, string | null> | null): Record<K, string> {
  if (row === null) throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
  for (const v of Object.values(row)) {
    if (v === null) throw new StoreError({ kind: "sqlite", message: "Invalid column type Null" });
  }
  return row as Record<K, string>;
}

/** Receive event `e` from a peer, once. */
export function workReceiveDelegation(
  db: ProjectDb,
  e: Incoming,
  post: Post | null,
  now: number,
): Received {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const saved = tx
        .query<{ digest: Uint8Array; outcome: string; reason: string | null }, [string, number]>(
          "SELECT digest,outcome,reason FROM work_peer_receipts WHERE link_id=?1 AND op=?2",
        )
        .get(e.link, e.op);
      if (saved !== null) {
        if (!sameBytes(saved.digest, e.digest))
          throw new StoreError({ kind: "idempotency_key_reused" });
        return { outcome: saved.outcome, changed: false, reason: saved.reason };
      }
      const live = linkActive(tx, e.link);
      let reason: string | null = null;
      if (live && e.kind === "offer") {
        reason =
          offerRefusal(tx, db.projectId, e) ??
          (post === null ? "The mapped group needs a local owner who can post." : null);
      }
      let done = false;
      if (live && reason === null) {
        if (e.kind === "offer") done = receiveOffer(db, tx, e, post, now);
        else if (e.kind === "cancel") done = receiveCancel(tx, e, now);
        else if (e.kind === "status" || e.kind === "result" || e.kind === "refused") {
          done = receiveReturn(db, tx, e, post, now);
        } else throw new StoreError({ kind: "invalid", message: "Invalid delegation event." });
      }
      let outcome = "late";
      if (done) outcome = "applied";
      else if (reason !== null) outcome = "refused";
      const lateResult = !done && e.kind === "result" ? e.event : null;
      tx.query(
        "INSERT INTO work_peer_receipts(link_id,op,digest,outcome,late_result,reason) VALUES(?1,?2,?3,?4,?5,?6)",
      ).run(e.link, e.op, e.digest, outcome, lateResult, reason);
      return { outcome, changed: done, reason };
    }),
  );
}

function receiveOffer(
  db: ProjectDb,
  tx: Database,
  e: Incoming,
  post: Post | null,
  now: number,
): boolean {
  const prior = getDelegation(tx, e.link, e.id, "in");
  if (prior !== null && prior.generation >= e.generation) return false;
  if (prior !== null) {
    if (
      prior.ticket_id !== e.ticket ||
      prior.mapping !== e.mapping ||
      prior.expected_base !== e.base ||
      prior.generation + 1 !== e.generation
    ) {
      throw rule("The new offer does not extend this delegation.");
    }
  } else if (e.generation !== 1) return false;
  const m = peerMap(tx, e.link, e.mapping);
  if (m === null) throw rule("Set the peer repository mapping before admitting this offer.");
  if (!mappingCurrent(tx, m)) throw rule("The peer mapping is no longer current.");
  const by: By = { actor: m.owner, role: null, now };
  adminTx(tx, by.actor);
  if (post === null || post.msg.sender_id !== m.owner || post.msg.chat_id !== m.chat_id) {
    throw rule("The mapped group needs a local owner who can post.");
  }
  const { brief, title, words } = texts(
    tx
      .query<{ brief: string | null; title: string | null; words: string | null }, [string]>(
        "SELECT json_extract(?1,'$.brief') AS brief,json_extract(?1,'$.brief.title') AS title,json_extract(?1,'$.brief.text') AS words",
      )
      .get(e.event),
  );
  let request: string;
  if (prior !== null) {
    const id = prior.request_id;
    if (id === null) throw notFound();
    const was = requestTx(tx, id);
    if (was === null) throw notFound();
    if (was.chat_id !== m.chat_id || was.origin !== e.id) throw rule("The mapping changed groups.");
    retirePeer(tx, prior, now);
    const r = requestTx(tx, id);
    if (r === null) throw notFound();
    senderTx(tx, db.projectId, r.chat_id, by, r.created_seq);
    tx.query(
      `UPDATE work_requests SET title=?2,text=?3,state='inbox',spec=NULL,
                accepted_spec_rev=NULL,spec_rev=0,cancel_pending=0,rev=rev+1,updated_at=?4 WHERE id=?1`,
    ).run(id, title, words, now);
    tx.query("DELETE FROM work_shapes WHERE request_id=?1").run(id);
    const line = lineTx(db, tx, post, null, [...post.msg.body].length);
    requestEvent(tx, id, r.chat_id, r.rev + 1, r.state, "inbox", by, "delegation_offer", line);
    request = id;
  } else {
    senderTx(tx, db.projectId, m.chat_id, by, null);
    const id = ulid();
    const code = `d${id.slice(15).toLowerCase()}`;
    const seq = writeTx(db, tx, post.msg, [], post.recipients, post.limits);
    tx.query(
      `INSERT INTO work_requests(id,code,title,text,state,chat_id,thread_id,origin,
                created_by,created_at,updated_at,created_seq)
                VALUES(?1,?2,?3,?4,'inbox',?5,?6,?7,?8,?9,?9,?10)`,
    ).run(id, code, title, words, m.chat_id, post.msg.id, e.id, m.owner, now, seq);
    requestEvent(tx, id, m.chat_id, 1, null, "inbox", by, "delegation_offer", post.msg.id);
    request = id;
  }
  tx.query(
    `INSERT INTO work_delegations(id,link_id,direction,generation,ticket_id,ticket_rev,request_id,
            mapping,repo,url,branch,expected_base,actor,state,brief,updated_at,map_rev)
            VALUES(?1,?2,'in',?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,'offered',?13,?14,?15)
            ON CONFLICT(link_id,id,direction) DO UPDATE SET generation=excluded.generation,
              ticket_rev=excluded.ticket_rev,repo=excluded.repo,url=excluded.url,branch=excluded.branch,actor=excluded.actor,
              state='offered',brief=excluded.brief,artifact=NULL,profile=NULL,local_ticket=NULL,updated_at=excluded.updated_at,
              map_rev=excluded.map_rev,peer_reason=NULL`,
  ).run(
    e.id,
    e.link,
    e.generation,
    e.ticket,
    e.revision,
    request,
    e.mapping,
    m.repo,
    m.url,
    m.branch,
    e.base,
    m.owner,
    brief,
    now,
    m.rev,
  );
  return true;
}

/** A person admits the pending offer `a` names: its Request is shaped, or (single) its one Ticket is Ready. */
export function workAdmitDelegation(
  db: ProjectDb,
  a: Admission,
  by: By,
  post: Post | null,
): Delegation {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by.actor);
      const d = getDelegation(tx, a.link, a.id, "in");
      if (d === null || d.request_id === null) throw notFound();
      const r = requestTx(tx, d.request_id);
      if (r === null) throw notFound();
      atRev(r.rev, a.if_rev);
      senderTx(tx, db.projectId, r.chat_id, by, r.created_seq);
      if (
        d.state !== "offered" ||
        d.generation !== a.generation ||
        r.state !== "inbox" ||
        !linkActive(tx, d.link_id)
      ) {
        throw rule("This generation is not a pending offer.");
      }
      const why = admissionRefusal(tx, db.projectId, d);
      if (why !== null) {
        retirePeer(tx, d, by.now);
        refusePeer(tx, d, why, by.now);
        const out = getDelegation(tx, d.link_id, d.id, "in");
        if (out === null) throw notFound();
        return out;
      }
      if (post === null) throw notFound();
      const p = profileTx(tx, a.profile);
      if (p === null || p.repo !== d.repo)
        throw rule("Use a local profile of the mapped repository.");
      let next = "shaping";
      if (a.single !== null) {
        const { id, root } = a.single;
        const { title, text, criteria } = texts(
          tx
            .query<
              { title: string | null; text: string | null; criteria: string | null },
              [string]
            >(
              "SELECT json_extract(?1,'$.title') AS title,json_extract(?1,'$.text') AS text,json_extract(?1,'$.criteria') AS criteria",
            )
            .get(d.brief),
        );
        const seq = writeTx(db, tx, root.msg, [], root.recipients, root.limits);
        tx.query(
          `INSERT INTO work_tickets(id,request_id,n,title,text,criteria,profile,state,thread_id,
                    created_by,created_at,updated_at,created_seq)
                    VALUES(?1,?2,?3,?4,?5,?6,?7,'ready',?8,?9,?10,?10,?11)`,
        ).run(
          id,
          r.id,
          r.next_ticket,
          title,
          text,
          criteria,
          p.name,
          root.msg.id,
          by.actor,
          by.now,
          seq,
        );
        tx.query(
          "UPDATE work_requests SET next_ticket=next_ticket+1,spec=?2,spec_rev=1,accepted_spec_rev=1 WHERE id=?1",
        ).run(r.id, text);
        openTx(tx, id, 1, "build", by.now);
        logTx(tx, "ticket", id, 1, "planned", by.actor, [null, "ready"], null, root.msg.id, by.now);
        changedTx(tx, "ticket", id, r.chat_id, "ready", 1, by.now);
        next = "building";
      }
      tx.query(
        `UPDATE work_delegations SET state='admitted',profile=?3,local_ticket=?4,updated_at=?5
                WHERE link_id=?1 AND id=?2 AND direction='in'`,
      ).run(d.link_id, d.id, p.name, a.single?.id ?? null, by.now);
      tx.query("UPDATE work_requests SET state=?2,rev=rev+1,updated_at=?3 WHERE id=?1").run(
        r.id,
        next,
        by.now,
      );
      const line = lineTx(db, tx, post, null, [...post.msg.body].length);
      requestEvent(tx, r.id, r.chat_id, r.rev + 1, r.state, next, by, "delegation_admit", line);
      enqueue(tx, d, '{"kind":"status","state":"admitted"}', by.now);
      const out = getDelegation(tx, d.link_id, d.id, "in");
      if (out === null) throw notFound();
      return out;
    }),
  );
}

function receiveReturn(
  db: ProjectDb,
  tx: Database,
  e: Incoming,
  post: Post | null,
  now: number,
): boolean {
  const d = getDelegation(tx, e.link, e.id, "out");
  if (d === null || !matchesGeneration(d, e) || !outActive(d)) return false;
  if (e.kind === "refused") {
    const { why } = texts(
      tx
        .query<{ why: string | null }, [string]>("SELECT json_extract(?1,'$.reason') AS why")
        .get(e.event),
    );
    return peerRefused(db, tx, d, why, post, now);
  }
  if (!["offered", "admitted", "building", "blocked"].includes(d.state)) return false;
  if (e.kind === "status") {
    tx.query(
      `UPDATE work_delegations SET state=json_extract(?3,'$.state'),peer_reason=json_extract(?3,'$.reason'),updated_at=?4
                WHERE id=?1 AND link_id=?2 AND direction='out'`,
    ).run(d.id, d.link_id, e.event, now);
    return true;
  }
  if (d.local_ticket === null) throw notFound();
  const t = ticketTx(tx, d.local_ticket);
  if (t === null) throw notFound();
  if (t.state !== "ready" || t.holder !== null) return false;
  tx.query(
    `UPDATE work_delegations SET state='returned',artifact=json_extract(?3,'$.artifact'),peer_reason=NULL,updated_at=?4
            WHERE id=?1 AND link_id=?2 AND direction='out'`,
  ).run(d.id, d.link_id, e.event, now);
  tx.query("UPDATE work_tickets SET waits=NULL,rev=rev+1,updated_at=?2 WHERE id=?1").run(t.id, now);
  openTx(tx, t.id, t.rev + 1, "verify", now);
  const line = post === null ? null : lineTx(db, tx, post, null, [...post.msg.body].length);
  changed(tx, t, "ready", { actor: d.actor, role: null, now }, "delegation_result", null, line);
  return true;
}

const matchesGeneration = (d: Delegation, e: Incoming) =>
  d.generation === e.generation &&
  d.ticket_id === e.ticket &&
  d.ticket_rev === e.revision &&
  d.mapping === e.mapping &&
  d.expected_base === e.base;

function receiveCancel(c: Database, e: Incoming, now: number): boolean {
  c.query("INSERT OR IGNORE INTO work_peer_cancels(link_id,id,generation) VALUES(?1,?2,?3)").run(
    e.link,
    e.id,
    e.generation,
  );
  const d = getDelegation(c, e.link, e.id, "in");
  if (d === null || !matchesGeneration(d, e) || d.state === "cancelled" || d.state === "revoked")
    return false;
  retirePeer(c, d, now);
  c.query(
    "UPDATE work_delegations SET state='cancelled',updated_at=?3 WHERE link_id=?1 AND id=?2 AND direction='in'",
  ).run(d.link_id, d.id, now);
  return true;
}

/** Journal Request `id`'s move from `from` to `to` as `op`, and tell the streams. */
export function requestEvent(
  c: Database,
  id: string,
  chat: string,
  rev: number,
  from: string | null,
  to: string,
  by: By,
  op: string,
  line: string | null,
): void {
  logTx(c, "request", id, rev, op, by.actor, [from, to], null, line, by.now);
  changedTx(c, "request", id, chat, to, rev, by.now);
}
