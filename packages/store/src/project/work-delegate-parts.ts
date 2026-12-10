/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Keep one cumulative candidate in flight for a peer plan (hitmeup-store
// project/work_delegate/parts.rs): a delegated plan's Tickets are parts in
// a fixed order, each starting at its predecessor's head.

import type { Database } from "bun:sqlite";
import { delegation, ulid } from "@hitmeup/proto";
import { read } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import { type By, type Post, personMayAct, type Ticket, ticketTx } from "./work.ts";
import { changed, type Delegation, enqueue, inbound, openingCommit } from "./work-delegate.ts";
import { peerOne } from "./work-delegate-runner.ts";
import { openTx } from "./work-dispatch.ts";
import { lineTx } from "./work-run-end.ts";
import type { Run } from "./work-runs.ts";
import { rule } from "./work-sender.ts";

export interface Part {
  ordinal: number;
  total: number;
  /** The predecessor's head and ref, once it has a result. */
  previous: [string, string] | null;
}

/** Preserve the approved dependencies; among eligible Tickets, use plan order. Null when it is no delegated plan. */
export function order(
  c: Database,
  req: string,
  edges: readonly (readonly number[])[],
): number[] | null {
  peerOne(c, req, 0);
  if (edges.length < 2 || inbound(c, req) === null) return null;
  const exists = c
    .query<{ x: number }, [string]>(
      "SELECT EXISTS(SELECT 1 FROM work_tickets WHERE request_id=?1 AND state NOT IN ('cancelled','superseded')) AS x",
    )
    .get(req)?.x;
  if (exists === 1) throw rule("Approve the delegated plan before creating its Tickets.");
  const out: number[] = [];
  while (out.length < edges.length) {
    const i = edges.findIndex(
      (e, k) => !out.includes(k) && e.every((n) => out.some((j) => n === j + 1)),
    );
    if (i < 0) throw rule("The delegated plan has invalid dependencies.");
    out.push(i);
  }
  return out;
}

/** Freeze the parts of Request `req`'s delegated plan in order; the first is the delegation's Ticket. */
export function freeze(c: Database, req: string, ordered: readonly string[]): void {
  const d = inbound(c, req);
  if (d === null) throw new StoreError({ kind: "not_found" });
  ordered.forEach((id, i) => {
    c.query(
      "INSERT INTO work_peer_parts(ticket_id,link_id,delegation_id,generation,ordinal) VALUES(?1,?2,?3,?4,?5)",
    ).run(id, d.link_id, d.id, d.generation, i + 1);
    if (i === 0) {
      c.query(
        "UPDATE work_delegations SET local_ticket=?3 WHERE link_id=?1 AND id=?2 AND direction='in'",
      ).run(d.link_id, d.id, id);
    }
  });
}

export function part(c: Database, ticket: string): Part | null {
  const r = c
    .query<{ ordinal: number; total: number; head: string | null; ref: string | null }, [string]>(
      `SELECT p.ordinal AS ordinal,(SELECT count(*) FROM work_peer_parts s WHERE s.link_id=p.link_id
          AND s.delegation_id=p.delegation_id AND s.generation=p.generation) AS total,
          r.head_sha AS head,r.ref AS ref
         FROM work_peer_parts p LEFT JOIN work_peer_parts prev ON prev.link_id=p.link_id
          AND prev.delegation_id=p.delegation_id AND prev.generation=p.generation AND prev.ordinal=p.ordinal-1
         LEFT JOIN work_runs r ON r.id=prev.run_id WHERE p.ticket_id=?1`,
    )
    .get(ticket);
  if (r === null) return null;
  return {
    ordinal: r.ordinal,
    total: r.total,
    previous: r.head !== null && r.ref !== null ? [r.head, r.ref] : null,
  };
}

export const workPeerPart = (db: ProjectDb, ticket: string) => read(db, (c) => part(c, ticket));

export function editGuard(c: Database, t: Ticket): void {
  if (part(c, t.id) !== null) {
    throw rule(
      "A Ticket in an approved delegated plan cannot change. Cancel this Ticket or make the change at the origin.",
    );
  }
}

export function moveGuard(c: Database, t: Ticket, to: string): void {
  if (to === "cancelled" || (to === "ready" && t.state === "ready" && personMayAct(t.waits)))
    return;
  editGuard(c, t);
}

/**
 * True for a one-Ticket offer or the final part: the caller publishes only
 * that artifact. The next Ticket is released in the same transaction as the
 * green end that records its predecessor.
 */
export function advance(
  db: ProjectDb,
  tx: Database,
  d: Delegation,
  t: Ticket,
  r: Run,
  by: By,
  post: Post | null,
): boolean {
  const p = part(tx, t.id);
  if (p === null) return true;
  if (d.local_ticket !== t.id || (p.ordinal > 1 && p.previous === null))
    throw new StoreError({ kind: "run_gone" });
  const base = p.previous?.[0] ?? openingCommit(tx, d);
  if (!delegation.sha(base) || r.base_sha !== base) {
    throw rule("A plan part must start at the approved predecessor commit.");
  }
  if (r.head_sha === null || !delegation.sha(r.head_sha)) {
    throw new StoreError({ kind: "invalid", message: "A plan part needs a full head commit id." });
  }
  const { changes } = tx
    .query(
      "UPDATE work_peer_parts SET run_id=?2 WHERE ticket_id=?1 AND generation=?3 AND run_id IS NULL",
    )
    .run(t.id, r.id, d.generation);
  if (changes !== 1) throw new StoreError({ kind: "run_gone" });
  if (p.ordinal === p.total) return true;
  const nextId = tx
    .query<{ id: string }, [string, string, number, number]>(
      `SELECT ticket_id AS id FROM work_peer_parts WHERE link_id=?1
        AND delegation_id=?2 AND generation=?3 AND ordinal=?4`,
    )
    .get(d.link_id, d.id, d.generation, p.ordinal + 1)?.id;
  if (nextId === undefined)
    throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
  const next = ticketTx(tx, nextId);
  if (next === null || next.state !== "backlog") throw new StoreError({ kind: "run_gone" });
  tx.query(
    "UPDATE work_tickets SET state='ready',rev=rev+1,waits=NULL,updated_at=?2 WHERE id=?1",
  ).run(nextId, by.now);
  tx.query(
    "UPDATE work_delegations SET local_ticket=?3,updated_at=?4 WHERE link_id=?1 AND id=?2 AND direction='in'",
  ).run(d.link_id, d.id, nextId, by.now);
  openTx(tx, nextId, next.rev + 1, "build", by.now);
  let line: string | null = null;
  if (post !== null) {
    const body = `${next.code}#${next.n}: Backlog → Ready. The prior part checked green.`;
    const msg = {
      ...post.msg,
      id: ulid(),
      thread_id: next.thread_id,
      reply_to: next.thread_id,
      body,
    };
    line = lineTx(
      db,
      tx,
      { ...post, msg, limits: { ...post.limits, sender_rate: null } },
      null,
      [...body].length,
    );
  }
  changed(tx, next, "ready", by, "delegation_next_part", null, line);
  const event =
    tx
      .query<{ j: string }, [string]>(
        "SELECT json_object('kind','status','state','building','reason',?1) AS j",
      )
      .get(`Part ${p.ordinal} of ${p.total} checked green.`)?.j ?? "";
  enqueue(tx, d, event, by.now);
  return false;
}
