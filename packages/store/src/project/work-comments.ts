/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Comments on a board item's fields (hitmeup-store project/work_comments.rs
// and its recovery.rs): threads anchored in a field at a version, the batch
// a return hands the agent, and how a person settles them. The writes are
// in work-comment-writes.ts, a Run's answers in work-comment-outcomes.ts.

import type { Database } from "bun:sqlite";
import type { Anchor } from "@hitmeup/proto";
import { read } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import { requestTx, ticketTx } from "./work.ts";
import { currentFields, type Kind, parse } from "./work-comment-fields.ts";
import { outActive, outbound } from "./work-delegate.ts";
import { getShape } from "./work-shape.ts";

export type { Kind } from "./work-comment-fields.ts";

const notFound = () => new StoreError({ kind: "not_found" });

/** Whether item `item` has a thread answered as not done and not settled yet. */
export function blocked(c: Database, item: string): boolean {
  return (
    c
      .query(
        "SELECT 1 FROM work_comment_threads WHERE item_id=?1 AND settled=0 AND disposition='not_done'",
      )
      .get(item) !== null
  );
}

/** Whether a returned batch of item `item` is still owed an answer. */
export function pending(c: Database, item: string): boolean {
  return (
    c.query("SELECT 1 FROM work_comment_returns WHERE item_id=?1 AND pending=1").get(item) !== null
  );
}

/** Whether item `item` is this project's own work (comments are kept only there). */
export function local(c: Database, kind: Kind, item: string): boolean {
  if (kind === "request") {
    const r = requestTx(c, item);
    if (r === null) throw notFound();
    return r.origin === null;
  }
  const t = ticketTx(c, item);
  if (t === null) throw notFound();
  const r = requestTx(c, t.request_id);
  if (r === null) throw notFound();
  const out = outbound(c, item);
  return r.origin === null && !(out !== null && outActive(out));
}

/** A thread's messages in order. */
function messages(c: Database, thread: string): Record<string, unknown>[] {
  return c
    .query<
      { kind: string; body: string; by: string | null; disposition: string | null; at: number },
      [string]
    >(
      `SELECT m.kind AS kind,m.body AS body,p.name AS by,m.disposition AS disposition,m.created_at AS at
       FROM work_comment_messages m
      LEFT JOIN principals p ON p.id=m.actor_id WHERE m.thread_id=?1 ORDER BY m.seq`,
    )
    .all(thread)
    .map((m) => ({ at: m.at, body: m.body, by: m.by, disposition: m.disposition, kind: m.kind }));
}

/** The characters `start..end` of `s` (Unicode scalar values, as Rust's chars). */
const chars = (s: string, start: number, end: number) => [...s].slice(start, end).join("");

/** The comments view of item `item`. */
export function view(c: Database, kind: Kind, item: string): Record<string, unknown> {
  if (!local(c, kind, item)) {
    return { comment_blocked: false, comment_fields: {}, comments: [], comments_local: false };
  }
  const fields = currentFields(c, kind, item);
  const rows = c
    .query<
      {
        id: string;
        original: string;
        anchor: string | null;
        binding: string | null;
        settled: number;
        disposition: string | null;
      },
      [string]
    >(
      `SELECT id,original,anchor,binding,settled,disposition FROM work_comment_threads
        WHERE item_id=?1 ORDER BY created_at,id`,
    )
    .all(item);
  const threads = rows.map((row) => {
    const original = parse<Anchor>(row.original);
    let anchor = row.anchor === null ? null : parse<Anchor>(row.anchor);
    if (anchor !== null) {
      const a = anchor;
      const text = fields.text.get(a.target);
      const holds =
        fields.versions.get(a.target) === (row.binding ?? undefined) &&
        text !== undefined &&
        a.range.end >= a.range.start &&
        chars(text, a.range.start, a.range.end) === a.quote;
      if (!holds) anchor = null;
    }
    return {
      anchor,
      id: row.id,
      last_disposition: row.disposition,
      messages: messages(c, row.id),
      original,
      settled: row.settled !== 0,
    };
  });
  const active = pending(c, item);
  const manual = available(c, kind, item);
  const retire = manual && active && !unresolved(c, item);
  const shape = manual ? getShape(c, item) : null;
  const retry = manual && shape !== null && shape.plan !== null && shape.returns < 3;
  return {
    comment_blocked: !active && blocked(c, item),
    comment_can_retire: retire,
    comment_can_retry: retry,
    comment_can_settle: !active || manual,
    comment_fields: Object.fromEntries(fields.text),
    comment_manual_recovery: manual,
    comment_pending: active,
    comments: threads,
    comments_local: true,
  };
}

/** Whether a manual recovery of Request `id`'s comment batch is open (manual shaping, no live Shape Run). */
export function available(c: Database, kind: Kind, id: string): boolean {
  if (kind !== "request" || !local(c, kind, id)) return false;
  return (
    c
      .query(
        `SELECT 1 FROM work_requests r
        JOIN work_shapes s ON s.request_id=r.id
        WHERE r.id=?1 AND r.state='shaping' AND r.cancel_pending=0 AND s.status='manual'
        AND NOT EXISTS(SELECT 1 FROM work_shape_runs a WHERE a.request_id=r.id AND a.state='running')`,
      )
      .get(id) !== null
  );
}

/** Whether Request `id`'s owed batch has a thread still unsettled. */
export function unresolved(c: Database, id: string): boolean {
  return (
    c
      .query(
        `SELECT 1 FROM work_comment_returns b
        JOIN json_each(b.handoff) h
        JOIN work_comment_threads t ON t.id=h.value->>'id'
        WHERE b.item_id=?1 AND b.pending=1 AND t.settled=0`,
      )
      .get(id) !== null
  );
}

/** Whether a manual recovery of Request `id` is open. */
export const manualRecovery = (c: Database, id: string) => available(c, "request", id);

/** The comments of item `id`. */
export function workComments(db: ProjectDb, kind: Kind, id: string): Record<string, unknown> {
  return read(db, (c) => view(c, kind, id));
}

/** The comment batch handed to Run `run` (an empty list when none). */
export function workCommentHandoff(db: ProjectDb, run: string): unknown {
  return read(db, (c) => {
    const s = c
      .query<{ h: string }, [string]>(
        "SELECT b.handoff AS h FROM work_comment_runs a JOIN work_comment_returns b ON b.id=a.return_id WHERE a.run_id=?1",
      )
      .get(run)?.h;
    return s === undefined ? [] : parse(s);
  });
}

/** Whether item `item` waits for a person to settle a thread answered as not done. */
export function workCommentsBlocked(db: ProjectDb, item: string): boolean {
  return read(db, (c) => blocked(c, item) && !pending(c, item));
}
