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
  const local =
    r !== null &&
    !r.cancel_pending &&
    r.origin === null &&
    (r.state === "building" || r.state === "shaping") &&
    inbound(c, r.id) === null;
  if (!local) {
    let code = `rev${id.slice(-9).toLowerCase()}`;
    while (requestTx(c, code) !== null) code = `rev${ulid().slice(-9).toLowerCase()}`;
    insertRequestTx(db, c, { id, code, title, text, chat_id: post.msg.chat_id }, by, post);
    return;
  }

  // One open follow-up Ticket per Request: while one is still in Backlog or
  // Ready, a new observation is appended to its text.
  const open = c
    .query<{ id: string; rev: number; text: string; state: string }, [string]>(
      `SELECT t.id, t.rev, t.text, t.state
         FROM work_review_followups f JOIN work_tickets t ON t.id=f.ticket_id
        WHERE t.request_id=?1 AND t.state IN ('backlog','ready')
        ORDER BY t.created_seq LIMIT 1`,
    )
    .get(r.id);
  if (open !== null) {
    c.query("UPDATE work_review_followups SET ticket_id=?3 WHERE source=?1 AND observation=?2").run(
      origin.key,
      observation,
      open.id,
    );
    c.query("UPDATE work_tickets SET text=?2, rev=rev+1, updated_at=?3 WHERE id=?1").run(
      open.id,
      `${open.text}\n\n${text}`,
      at,
    );
    // A Ready Ticket's intent names the revision it hands out.
    if (open.state === "ready") {
      retireTx(c, open.id, at);
      openTx(c, open.id, open.rev + 1, "build", at);
    }
    c.query("UPDATE work_requests SET rev=rev+1, updated_at=?2 WHERE id=?1").run(r.id, at);
    logTx(
      c,
      "ticket",
      open.id,
      open.rev + 1,
      "edited",
      actor,
      [open.state, open.state],
      null,
      open.id,
      at,
    );
    changedTx(c, "ticket", open.id, r.chat_id, open.state, open.rev + 1, at);
    logTx(c, "request", r.id, r.rev + 1, "ticket", actor, [r.state, r.state], title, null, at);
    changedTx(c, "request", r.id, r.chat_id, r.state, r.rev + 1, at);
    return;
  }

  // Tickets start only in Building: a follow-up written in Shaping waits in
  // Backlog and is readied when the Request goes to Building.
  const state = r.state === "building" ? "ready" : "backlog";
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
  if (state === "ready") openTx(c, id, 1, "build", at);
  c.query(
    "UPDATE work_requests SET next_ticket=next_ticket+1, rev=rev+1, updated_at=?2 WHERE id=?1",
  ).run(r.id, at);
  logTx(c, "ticket", id, 1, "created", actor, [null, state], text, id, at);
  changedTx(c, "ticket", id, r.chat_id, state, 1, at);
  logTx(c, "request", r.id, r.rev + 1, "ticket", actor, [r.state, r.state], title, null, at);
  changedTx(c, "request", r.id, r.chat_id, r.state, r.rev + 1, at);
}
