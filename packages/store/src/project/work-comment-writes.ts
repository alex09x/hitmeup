/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A person's comment writes (hitmeup-store project/work_comments/writes.rs
// and recovery.rs): a return with new comments (the batch the next Run is
// handed), settling a thread, and retiring an owed batch during manual
// shaping. Each is keyed: a repeat with the same key and request answers
// with the stored result.

import type { Database } from "bun:sqlite";
import { canonicalJson, type Draft, draftsError, RETURN_BYTES, ulid } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { sameBytes } from "../ops.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { writeTx } from "./messages.ts";
import { atRev, type By, changedTx, logTx, type Post, requestTx, ticketTx } from "./work.ts";
import { currentFields, type Kind, parse } from "./work-comment-fields.ts";
import { available, blocked, local, pending, unresolved, view } from "./work-comments.ts";
import { rule, senderTx } from "./work-sender.ts";
import { human, returnShapeTx } from "./work-shape.ts";
import { moveTicketTx } from "./work-tickets.ts";

/** The caller's key for a comment write, and the digest of what it asked. */
export interface CommentKey {
  key: string;
  digest: Uint8Array;
}

/** A return with comments. */
export interface ReturnComments {
  rev: number;
  note: string;
  drafts: readonly Draft[];
  max_line: number;
}

/** The item a comment write changes, as it is now. */
interface Item {
  rev: number;
  state: string;
  chat: string;
  kind: Kind;
}

const notFound = () => new StoreError({ kind: "not_found" });
const invalid = (message: string) => new StoreError({ kind: "invalid", message });

/** The item, if `by` may write comments on it now. */
function item(db: ProjectDb, c: Database, kind: Kind, id: string, by: By): Item {
  const t = kind === "ticket" ? ticketTx(c, id) : null;
  if (kind === "ticket" && t === null) throw notFound();
  const r = requestTx(c, t === null ? id : t.request_id);
  if (r === null) throw notFound();
  human(c, db.projectId, r, by);
  if (t === null) return { rev: r.rev, state: r.state, chat: r.chat_id, kind };
  senderTx(c, db.projectId, t.chat_id, by, Math.min(t.created_seq, t.request_seq));
  return { rev: t.rev, state: t.state, chat: t.chat_id, kind };
}

/** The stored result of the same keyed write, if one was made. */
function replay(c: Database, id: string, key: CommentKey, op: string, by: By): unknown | null {
  const v = c
    .query<{ operation: string; digest: Uint8Array; response: string }, [string, string, string]>(
      "SELECT operation,digest,response FROM work_comment_receipts WHERE actor=?1 AND item_id=?2 AND key=?3",
    )
    .get(by.actor, id, key.key);
  if (v === null) return null;
  if (v.operation === op && sameBytes(v.digest, key.digest)) return parse(v.response);
  throw new StoreError({ kind: "idempotency_key_reused" });
}

/** Keep the result of a keyed write. */
function receipt(
  c: Database,
  id: string,
  key: CommentKey,
  op: string,
  by: By,
  result: unknown,
): void {
  c.query(
    "INSERT INTO work_comment_receipts(actor,item_id,key,operation,digest,response) VALUES(?1,?2,?3,?4,?5,?6)",
  ).run(by.actor, id, key.key, op, key.digest, canonicalJson(result));
}

type Thread = {
  id: string;
  anchor: Record<string, unknown> | null;
  original: Record<string, unknown>;
  messages: unknown[];
};

/** The hand-off entry of one thread: its anchor (or its original, detached), its last comment, and recent history. */
function handoffOf(t: Thread): Record<string, unknown> {
  const anchor = t.anchor ?? t.original;
  const history = t.messages as { kind?: unknown; body?: unknown }[];
  const body = [...history].reverse().find((m) => m.kind === "comment")?.body ?? null;
  const recent: unknown[] = [];
  let bytes = 0;
  for (const m of [...history].reverse()) {
    const size = Buffer.byteLength(canonicalJson(m));
    if (bytes + size > 12_000 || recent.length === 8) break;
    bytes += size;
    recent.push(m);
  }
  recent.reverse();
  const detached = t.anchor === null;
  return {
    body,
    detached,
    history: recent,
    history_truncated: recent.length !== history.length,
    id: t.id,
    original_range: t.original.range,
    quote: anchor.quote,
    range: detached ? null : anchor.range,
    target: anchor.target,
  };
}

/** Record `drafts` on `item`, and make the batch the next Run is handed; its id, or null when there is nothing to hand. */
function submit(
  c: Database,
  kind: Kind,
  item: string,
  by: By,
  drafts: readonly Draft[],
): string | null {
  const fields = currentFields(c, kind, item);
  const why = draftsError(drafts, fields.text);
  if (why !== undefined) throw invalid(why);
  const ids = new Set<string>();
  for (const d of drafts) {
    let id: string;
    if (d.anchor !== undefined && d.anchor !== null) {
      id = ulid();
      c.query(
        "INSERT INTO work_comment_threads(id,kind,item_id,original,anchor,binding,created_at) VALUES(?1,?2,?3,?4,?4,?5,?6)",
      ).run(
        id,
        kind,
        item,
        canonicalJson(d.anchor),
        fields.versions.get(d.anchor.target) ?? null,
        by.now,
      );
    } else {
      if (d.thread_id === undefined || d.thread_id === null)
        throw invalid("Give a comment thread.");
      id = d.thread_id;
      const { changes } = c
        .query("UPDATE work_comment_threads SET settled=0 WHERE id=?1 AND item_id=?2 AND kind=?3")
        .run(id, item, kind);
      if (changes !== 1) throw notFound();
    }
    c.query(
      "INSERT INTO work_comment_messages(thread_id,kind,body,actor_id,created_at) VALUES(?1,'comment',?2,?3,?4)",
    ).run(id, d.body.trim(), by.actor, by.now);
    ids.add(id);
  }
  const more = (sql: string) => {
    for (const r of c.query<{ id: string }, [string]>(sql).all(item)) ids.add(r.id);
  };
  more(
    "SELECT id FROM work_comment_threads WHERE item_id=?1 AND settled=0 AND disposition='not_done'",
  );
  // Preserve unresolved conversation from the owed batch on a manual retry.
  more(`SELECT t.id AS id FROM work_comment_threads t
        JOIN work_comment_returns b ON b.item_id=t.item_id AND b.pending=1
        JOIN json_each(b.handoff) h ON h.value->>'id'=t.id
        WHERE t.item_id=?1 AND t.settled=0`);
  if (ids.size > 32) throw rule("A return can carry up to 32 threads. Settle older threads first.");
  const threads = (view(c, kind, item).comments ?? []) as Thread[];
  const handoff = threads.filter((t) => ids.has(t.id)).map(handoffOf);
  const payload = canonicalJson(handoff);
  if (Buffer.byteLength(payload) > RETURN_BYTES) {
    throw rule("The comment hand-off is too large. Settle older threads first.");
  }
  c.query("UPDATE work_comment_returns SET pending=0 WHERE item_id=?1 AND pending=1").run(item);
  if (handoff.length === 0) return null;
  const id = ulid();
  c.query("INSERT INTO work_comment_returns(id,item_id,handoff,pending) VALUES(?1,?2,?3,1)").run(
    id,
    item,
    payload,
  );
  return id;
}

/** Return item `id` with comments: a Request back to shaping, a Ticket from Review to Ready. */
export function workCommentReturn(
  db: ProjectDb,
  kind: Kind,
  id: string,
  key: CommentKey,
  input: ReturnComments,
  by: By,
  post: Post,
): unknown {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const current = item(db, tx, kind, id, by);
      const again = replay(tx, id, key, "return", by);
      if (again !== null) return again;
      atRev(current.rev, input.rev);
      if (!local(tx, kind, id)) throw rule("Comments can be returned only on local work.");
      if (kind === "ticket" && current.state !== "review")
        throw rule("Return a Ticket from Review.");
      const batch =
        input.drafts.length === 0 && !blocked(tx, id) && !pending(tx, id)
          ? null
          : submit(tx, kind, id, by, input.drafts);
      if (kind === "request") returnShapeTx(db, tx, id, input.rev, input.note, by, post);
      else {
        const move = {
          to: "ready",
          waits: null,
          holder: null,
          note: input.note,
          body_chars: input.max_line,
        };
        moveTicketTx(db, tx, id, input.rev, move, by, post);
      }
      const result = { return_id: batch, rev: input.rev + 1 };
      receipt(tx, id, key, "return", by, result);
      return result;
    }),
  );
}

/** Settle thread `thread` of item `id` (at `rev`). */
export function workCommentSettle(
  db: ProjectDb,
  kind: Kind,
  id: string,
  thread: string,
  rev: number,
  key: CommentKey,
  by: By,
  post: Post,
): unknown {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const it = item(db, tx, kind, id, by);
      const op = `settle/${thread}`;
      const again = replay(tx, id, key, op, by);
      if (again !== null) return again;
      atRev(it.rev, rev);
      if (!local(tx, kind, id)) throw rule("Settle comments on local work.");
      const t = tx
        .query<{ settled: number; disposition: string | null }, [string, string]>(
          "SELECT settled,disposition FROM work_comment_threads WHERE id=?1 AND item_id=?2",
        )
        .get(thread, id);
      if (t === null) throw notFound();
      if (pending(tx, id) && !available(tx, kind, id)) {
        throw rule("The agent still owes an answer. Settle this thread after its return.");
      }
      let next = rev;
      if (t.settled === 0) {
        tx.query("UPDATE work_comment_threads SET settled=1 WHERE id=?1").run(thread);
        if (t.disposition === "not_done" || pending(tx, id)) {
          next += 1;
          const table = kind === "request" ? "work_requests" : "work_tickets";
          tx.query(`UPDATE ${table} SET rev=rev+1,updated_at=?2 WHERE id=?1`).run(id, by.now);
        }
        tx.query(
          "INSERT INTO work_comment_messages(thread_id,kind,body,actor_id,created_at) VALUES(?1,'settled','Thread settled.',?2,?3)",
        ).run(thread, by.actor, by.now);
        writeTx(db, tx, post.msg, [], post.recipients, post.limits);
        logTx(
          tx,
          it.kind,
          id,
          next,
          "comment_settled",
          by.actor,
          [it.state, it.state],
          thread,
          post.msg.id,
          by.now,
        );
        changedTx(tx, it.kind, id, it.chat, it.state, next, by.now);
      }
      const result = { rev: next, settled: true, thread_id: thread };
      receipt(tx, id, key, op, by, result);
      return result;
    }),
  );
}

/** Retire an owed batch only after a person has settled all of its threads. */
export function workCommentRetire(
  db: ProjectDb,
  id: string,
  rev: number,
  key: CommentKey,
  by: By,
  post: Post,
): unknown {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const it = item(db, tx, "request", id, by);
      const again = replay(tx, id, key, "retire", by);
      if (again !== null) return again;
      atRev(it.rev, rev);
      if (!available(tx, "request", id) || !pending(tx, id)) {
        throw rule(
          "Retire an owed comment batch only during manual shaping with no live Shape Run.",
        );
      }
      if (unresolved(tx, id))
        throw rule("Settle every thread in the owed batch before retiring it.");
      tx.query("UPDATE work_comment_returns SET pending=0 WHERE item_id=?1 AND pending=1").run(id);
      tx.query("UPDATE work_requests SET rev=rev+1,updated_at=?2 WHERE id=?1").run(id, by.now);
      writeTx(db, tx, post.msg, [], post.recipients, post.limits);
      logTx(
        tx,
        "request",
        id,
        rev + 1,
        "comment_return_retired",
        by.actor,
        [it.state, it.state],
        null,
        post.msg.id,
        by.now,
      );
      changedTx(tx, "request", id, it.chat, it.state, rev + 1, by.now);
      const result = { comment_pending: false, rev: rev + 1 };
      receipt(tx, id, key, "retire", by, result);
      return result;
    }),
  );
}
