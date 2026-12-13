/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import type { Database } from "bun:sqlite";
import { ulid } from "@hitmeup/proto";
import type { ProjectDb } from "./index.ts";
import { writeTx } from "./messages.ts";
import { recordSourceTx } from "./review-followup-source.ts";
import { changedTx, logTx, type Post, requestTx } from "./work.ts";
import { inbound } from "./work-delegate.ts";
import { openTx, retireTx } from "./work-dispatch.ts";
import { insertRequestTx } from "./work-requests.ts";

interface Origin {
  key: string;
  label: string;
  request: string | null;
  chat: string;
  profile?: string | null;
  /** The Ticket the review was written about; the follow-up waits for it to land. */
  ticket?: string | null;
  /** Add new observations to the same follow-up while it can still take work. */
  single?: boolean;
}

/** Whether the source Ticket still has to land: it exists and is not done, cancelled or superseded. */
function blocks(c: Database, source: string | null | undefined): source is string {
  if (!source) return false;
  const row = c
    .query<{ state: string }, [string]>("SELECT state FROM work_tickets WHERE id=?1")
    .get(source);
  return row !== null && !["done", "cancelled", "superseded"].includes(row.state);
}

/** Add `source` to what `id` waits for, unless that is itself or would make a circle. */
function addBlock(c: Database, id: string, source: string): boolean {
  if (source === id) return false;
  const circle = c
    .query<{ x: number }, [string, string]>(
      `WITH RECURSIVE up(t) AS (SELECT ?1 UNION SELECT blocked_by FROM work_blocks, up
               WHERE ticket_id=up.t) SELECT EXISTS(SELECT 1 FROM up WHERE t=?2) AS x`,
    )
    .get(source, id);
  if (circle?.x === 1) return false;
  c.query("INSERT OR IGNORE INTO work_blocks(ticket_id, blocked_by) VALUES (?1,?2)").run(
    id,
    source,
  );
  return true;
}

/** Record one observation with its destination in the verdict's transaction. */
export function followUpTx(
  db: ProjectDb,
  c: Database,
  origin: Origin,
  observation: string,
  actor: string,
  at: number,
): void {
  const id = ulid();
  const added = c
    .query("INSERT OR IGNORE INTO work_review_followups(source, observation) VALUES (?1, ?2)")
    .run(origin.key, observation);
  if (added.changes === 0) return;

  const r = origin.request === null ? null : requestTx(c, origin.request);
  const text = `Review of ${origin.label}\n\n${observation}`;
  const title = `Follow up on ${origin.label}`;
  const local =
    r !== null &&
    !r.cancel_pending &&
    r.origin === null &&
    (r.state === "building" || r.state === "shaping") &&
    inbound(c, r.id) === null;
  const destination = origin.single
    ? c
        .query<{ ticket_id: string | null; request_id: string | null }, [string, number]>(
          `SELECT f.ticket_id, f.request_id FROM work_review_followups f
             LEFT JOIN work_tickets t ON t.id=f.ticket_id
             LEFT JOIN work_requests r ON r.id=f.request_id
            WHERE f.source=?1
              AND ((?2 AND t.state IN ('backlog','ready') AND t.waits IS NULL)
                OR (r.state='inbox' AND NOT r.cancel_pending))
            ORDER BY coalesce(t.created_at, r.created_at) DESC, coalesce(t.id, r.id) DESC
            LIMIT 1`,
        )
        .get(origin.key, Number(local))
    : null;
  if (destination?.request_id) {
    const request = requestTx(c, destination.request_id);
    if (request !== null) {
      c.query(
        "UPDATE work_review_followups SET request_id=?3 WHERE source=?1 AND observation=?2",
      ).run(origin.key, observation, request.id);
      c.query("UPDATE work_requests SET text=text || ?2, rev=rev+1, updated_at=?3 WHERE id=?1").run(
        request.id,
        `\n\n${text}`,
        at,
      );
      changedTx(c, "request", request.id, request.chat_id, request.state, request.rev + 1, at);
      if (origin.ticket) recordSourceTx(c, request.id, origin.ticket);
      return;
    }
  }
  const post: Post = {
    msg: {
      id,
      chat_kind: "group",
      chat_id: r?.chat_id ?? origin.chat,
      thread_id: id,
      reply_to: null,
      sender_id: actor,
      kind: "event",
      body: title,
      selectors: "{}",
      refs: null,
      hops: 0,
      priority: "normal",
      deliver_by: null,
      created_at: at,
      session_id: null,
      attachments: [],
      expires_at: null,
      collect_until: null,
      remote_targets: [],
      directory: null,
      authority: null,
    },
    recipients: [],
    limits: { fanout: 0, inbox_wake: 0, urgent_reserve: 0, sender_rate: null },
  };
  const by = { actor, role: null, now: at };
  if (!local) {
    let code = `rev${id.slice(-9).toLowerCase()}`;
    while (requestTx(c, code) !== null) code = `rev${ulid().slice(-9).toLowerCase()}`;
    insertRequestTx(db, c, { id, code, title, text, chat_id: post.msg.chat_id }, by, post);
    if (origin.single) {
      c.query(
        "UPDATE work_review_followups SET request_id=?3 WHERE source=?1 AND observation=?2",
      ).run(origin.key, observation, id);
    }
    // Its Tickets wait for a source that has not reached Done (cancelled or superseded too).
    if (origin.ticket) recordSourceTx(c, id, origin.ticket);
    return;
  }

  // One open follow-up Ticket per Request: while one is still in Backlog or
  // Ready, a new observation is appended to its text.
  if (r === null) return;
  const open = origin.single
    ? c
        .query<
          { id: string; rev: number; text: string; state: string; waits: string | null },
          [string]
        >("SELECT id, rev, text, state, waits FROM work_tickets WHERE id=?1")
        .get(destination?.ticket_id ?? "")
    : c
        .query<
          { id: string; rev: number; text: string; state: string; waits: string | null },
          [string]
        >(
          `SELECT t.id, t.rev, t.text, t.state, t.waits
           FROM work_review_followups f JOIN work_tickets t ON t.id=f.ticket_id
          WHERE t.request_id=?1 AND t.state IN ('backlog','ready')
            AND f.source NOT LIKE 'review-cap:%'
          ORDER BY t.created_seq LIMIT 1`,
        )
        .get(r.id);
  if (open !== null) {
    c.query("UPDATE work_review_followups SET ticket_id=?3 WHERE source=?1 AND observation=?2").run(
      origin.key,
      observation,
      open.id,
    );
    const rev = open.rev + 1;
    c.query("UPDATE work_tickets SET text=?2, rev=?4, updated_at=?3 WHERE id=?1").run(
      open.id,
      `${open.text}\n\n${text}`,
      at,
      rev,
    );
    const waits = blocks(c, origin.ticket) && addBlock(c, open.id, origin.ticket ?? "");
    let state = open.state;
    if (open.state === "ready" && waits) {
      // A new unfinished block takes a Ready Ticket back to Backlog.
      retireTx(c, open.id, at);
      c.query("UPDATE work_tickets SET state='backlog' WHERE id=?1").run(open.id);
      state = "backlog";
    } else if (open.state === "ready" && open.waits === null) {
      // A Ready Ticket's intent names the revision it hands out.
      retireTx(c, open.id, at);
      openTx(c, open.id, rev, "build", at);
    }
    c.query("UPDATE work_requests SET rev=rev+1, updated_at=?2 WHERE id=?1").run(r.id, at);
    logTx(c, "ticket", open.id, rev, "edited", actor, [open.state, state], null, open.id, at);
    changedTx(c, "ticket", open.id, r.chat_id, state, rev, at);
    logTx(c, "request", r.id, r.rev + 1, "ticket", actor, [r.state, r.state], title, null, at);
    changedTx(c, "request", r.id, r.chat_id, r.state, r.rev + 1, at);
    return;
  }

  // Tickets start only in Building: a follow-up written in Shaping waits in
  // Backlog and is readied when the Request goes to Building.
  // It also waits in Backlog for a source Ticket that has not landed.
  const waits = blocks(c, origin.ticket);
  const state = r.state === "building" && !waits ? "ready" : "backlog";
  const seq = writeTx(db, c, post.msg, [], post.recipients, post.limits);
  c.query(
    `INSERT INTO work_tickets(id, request_id, n, title, text, criteria, profile, state,
                    thread_id, created_by, created_at, updated_at, created_seq)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?11, ?1, ?8, ?9, ?9, ?10)`,
  ).run(
    id,
    r.id,
    r.next_ticket,
    title,
    text,
    JSON.stringify([
      { id: "c1", text: "Address the review observation described in this Ticket." },
    ]),
    origin.profile ?? null,
    actor,
    at,
    seq,
    state,
  );
  c.query("UPDATE work_review_followups SET ticket_id=?3 WHERE source=?1 AND observation=?2").run(
    origin.key,
    observation,
    id,
  );
  if (waits) addBlock(c, id, origin.ticket ?? "");
  if (state === "ready") openTx(c, id, 1, "build", at);
  c.query(
    "UPDATE work_requests SET next_ticket=next_ticket+1, rev=rev+1, updated_at=?2 WHERE id=?1",
  ).run(r.id, at);
  logTx(c, "ticket", id, 1, "created", actor, [null, state], text, id, at);
  changedTx(c, "ticket", id, r.chat_id, state, 1, at);
  logTx(c, "request", r.id, r.rev + 1, "ticket", actor, [r.state, r.state], title, null, at);
  changedTx(c, "request", r.id, r.chat_id, r.state, r.rev + 1, at);
}
