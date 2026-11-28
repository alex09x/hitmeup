/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `ask --collect`: one question to many, one digest back (hitmeup-store
// project/collections.rs).
//
// - Opened with its question, in the send's transaction: the woken
//   recipients are the respondents, frozen then; one answer slot per
//   principal (not per session).
// - A reply to the question from a respondent before `closes_at` fills its
//   slot (the latest wins; earlier ones stay in the thread). Later replies
//   stay in the thread and change nothing.
// - Closing is one transaction, at most once (also after a restart): it
//   records each respondent's outcome and posts the digest (`kind: digest`)
//   in the question's thread, delivered to the asker only.

import type { Database } from "bun:sqlite";
import { ulid } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { event } from "./events.ts";
import { canReadSql, liveSql } from "./expiry.ts";
import { onEvent } from "./group-log.ts";
import type { ProjectDb } from "./index.ts";
import { projectRetentionTx } from "./retention.ts";

/** One respondent's slot. */
export interface Respondent {
  principal_id: string;
  answer_id: string | null;
  answered_at: number | null;
  /** Set at close: `answered`, `no_answer`, `unseen`, `not_delivered`, or `cancelled` (the question went first). */
  outcome: string | null;
}

/** A collection and its outcome per respondent. */
export interface Collection {
  id: string;
  question_id: string;
  author_id: string;
  closes_at: number;
  closed_at: number | null;
  digest_id: string | null;
  respondents: Respondent[];
}

/** No upper bound (Rust's i64::MAX as a limit or a sentinel time). */
const TOP = Number.MAX_SAFE_INTEGER;

/** Open the collection of `question`, its respondents frozen now. */
export function openTx(
  c: Database,
  question: string,
  author: string,
  until: number,
  respondents: readonly string[],
): void {
  const id = ulid();
  c.query(
    "INSERT INTO collections(id, question_id, author_id, closes_at) VALUES (?1,?2,?3,?4)",
  ).run(id, question, author, until);
  const add = c.query(
    "INSERT OR IGNORE INTO collection_answers(collection_id, principal_id) VALUES (?1,?2)",
  );
  for (const p of respondents) add.run(id, p);
}

/** A reply to a collecting question fills its sender's slot while it is open. */
export function answerTx(
  c: Database,
  question: string,
  sender: string,
  answer: string,
  now: number,
): void {
  c.query(
    `UPDATE collection_answers SET answer_id=?3, answered_at=?4
         WHERE principal_id=?2 AND collection_id IN (
           SELECT id FROM collections WHERE question_id=?1 AND closed_at IS NULL AND closes_at > ?4)`,
  ).run(question, sender, answer, now);
}

/** The collection of question `key`, or by its own or its digest's id, with every respondent. */
export function collection(db: ProjectDb, key: string): Collection | null {
  return collectionPage(db, key, null, TOP);
}

/** Whether `principal` is one of collection `id`'s respondents. */
export function isRespondent(db: ProjectDb, id: string, principal: string): boolean {
  return read(
    db,
    (c) =>
      c
        .query("SELECT 1 FROM collection_answers WHERE collection_id=?1 AND principal_id=?2")
        .get(id, principal) !== null,
  );
}

/**
 * If a message from `sender` replying to `replyTo` at `at` is an answer to a
 * collecting question: its collection and whether it is late. Only a
 * respondent's direct reply to the question is one; late = at or after the
 * window (or the close).
 */
export function answerOf(
  db: ProjectDb,
  replyTo: string,
  sender: string,
  at: number,
): { collection: string; late: boolean } | null {
  const r = read(db, (c) =>
    c
      .query<{ id: string; late: number }, [string, string, number]>(
        `SELECT c.id AS id, (?3 >= c.closes_at OR (c.closed_at IS NOT NULL AND ?3 >= c.closed_at)) AS late
                 FROM collections c JOIN collection_answers a
                   ON a.collection_id=c.id AND a.principal_id=?2
                 WHERE c.question_id=?1`,
      )
      .get(replyTo, sender, at),
  );
  return r === null ? null : { collection: r.id, late: r.late !== 0 };
}

/** How many respondents have each outcome (closed collections). */
export function collectionCounts(db: ProjectDb, id: string): { outcome: string; n: number }[] {
  return read(db, (c) =>
    c
      .query<{ outcome: string; n: number }, [string]>(
        `SELECT outcome, COUNT(*) AS n FROM collection_answers
                 WHERE collection_id=?1 AND outcome IS NOT NULL GROUP BY outcome`,
      )
      .all(id),
  );
}

/** collection, with at most `limit` respondents after principal `after` (in principal order). */
export function collectionPage(
  db: ProjectDb,
  key: string,
  after: string | null,
  limit: number,
): Collection | null {
  return read(db, (c) => {
    const col = c
      .query<Omit<Collection, "respondents">, [string]>(
        `SELECT id, question_id, author_id, closes_at, closed_at, digest_id FROM collections
                     WHERE id=?1 OR question_id=?1 OR digest_id=?1`,
      )
      .get(key);
    if (col === null) return null;
    const respondents = c
      .query<Respondent, [string, string, number]>(
        `SELECT principal_id, answer_id, answered_at, outcome FROM collection_answers
                 WHERE collection_id=?1 AND principal_id > ?2 ORDER BY principal_id LIMIT ?3`,
      )
      .all(col.id, after ?? "", limit);
    return { ...col, respondents };
  });
}

/**
 * Close every collection due at `now` (at most `limit`), each in its own
 * transaction and at most once; the closed ids. `wakeSlots` is the inbox
 * limit for the digest's wake (over it, it arrives passive).
 */
export function closeDueCollections(
  db: ProjectDb,
  now: number,
  limit: number,
  wakeSlots: number,
): string[] {
  const due = read(db, (c) =>
    c
      .query<{ id: string }, [number, number]>(
        "SELECT id FROM collections WHERE closed_at IS NULL AND closes_at <= ?1 ORDER BY closes_at LIMIT ?2",
      )
      .all(now, limit),
  );
  return due.map((r) => r.id).filter((id) => closeCollection(db, id, now, wakeSlots));
}

const OUTCOMES = `UPDATE collection_answers SET outcome = CASE
                   WHEN answer_id IS NOT NULL AND EXISTS (
                          SELECT 1 FROM messages m WHERE m.id=answer_id AND ${liveSql("m", "?3", "?6")})
                     THEN 'answered'
                   WHEN NOT EXISTS (SELECT 1 FROM deliveries d JOIN principals p ON p.id=d.recipient_id
                                WHERE d.message_id=?2 AND d.recipient_id=principal_id AND d.retired_at IS NULL
                                  AND d.state NOT IN ('expired','dead')
                                  AND p.removed_at IS NULL AND p.paused_at IS NULL)
                     THEN 'not_delivered'
                   -- the EARLIEST sign it was handed over (taken, read, acked)
                   WHEN EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id=?2 AND d.recipient_id=principal_id
                                  AND MIN(COALESCE(d.delivered_at, ?5), COALESCE(d.read_at, ?5),
                                          COALESCE(d.acked_at, ?5)) <= ?4)
                     THEN 'no_answer'
                   ELSE 'unseen' END
                 WHERE collection_id=?1`;

/**
 * Close one collection: outcomes and the digest, in one transaction; false
 * if it was closed already.
 *
 * - A question deleted or past its ttl cancels it: closed, no digest.
 * - Outcomes at `closes_at`: `answered` (a live answer); `no_answer` (the
 *   respondent read, took or acked the question by then); `unseen` (queued
 *   for it, never read or taken by then); `not_delivered` (no live
 *   delivery, or the respondent is paused or gone).
 * - The digest keeps the causal hop count of what it summarises.
 * - It reaches the asker under the current rules: as history (retired) when
 *   the asker can no longer read the chat, passive when its inbox is full,
 *   else a wake.
 */
function closeCollection(db: ProjectDb, id: string, now: number, wakeSlots: number): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      if (
        tx
          .query("UPDATE collections SET closed_at=?2 WHERE id=?1 AND closed_at IS NULL")
          .run(id, now).changes === 0
      ) {
        return false;
      }
      const col = tx
        .query<{ question_id: string; author_id: string; closes_at: number }, [string]>(
          "SELECT question_id, author_id, closes_at FROM collections WHERE id=?1",
        )
        .get(id);
      // As rusqlite's query_row: no row is a database error, and the close rolls back.
      if (col === null) throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
      const { question_id: question, author_id: author } = col;
      // Gone (deleted, ttl, chat or project retention) by the one rule every
      // read uses, with the policy as of this transaction.
      const proj = projectRetentionTx(tx).messages;
      const live = tx
        .query<
          { chat_kind: string; chat_id: string; thread_id: string; hops: number },
          [string, number, number | null]
        >(
          `SELECT m.chat_kind AS chat_kind, m.chat_id AS chat_id, m.thread_id AS thread_id, m.hops AS hops
                 FROM messages m WHERE m.id=?1 AND ${liveSql("m", "?2", "?3")}`,
        )
        .get(question, now, proj);
      if (live === null) {
        tx.query("UPDATE collection_answers SET outcome='cancelled' WHERE collection_id=?1").run(
          id,
        );
        return true;
      }
      tx.query(OUTCOMES).run(id, question, now, col.closes_at, TOP, proj);
      const count = tx.query<{ n: number }, [string, string]>(
        "SELECT COUNT(*) AS n FROM collection_answers WHERE collection_id=?1 AND outcome=?2",
      );
      const [a, na, un, nd] = ["answered", "no_answer", "unseen", "not_delivered"].map(
        (o) => count.get(id, o)?.n ?? 0,
      );
      const body = `${a} answered, ${na} no answer, ${un} unseen, ${nd} not delivered.`;
      // The causal depth of what it summarises: the question's, or an
      // answer's if deeper.
      const hops =
        tx
          .query<{ h: number }, [string, number]>(
            `SELECT MAX(?2, COALESCE((SELECT MAX(m.hops) FROM collection_answers a
                                          JOIN messages m ON m.id = a.answer_id
                                          WHERE a.collection_id=?1), 0)) AS h`,
          )
          .get(id, live.hops)?.h ?? live.hops;
      const digest = ulid();
      const audience = `${live.chat_kind}:${live.chat_id}`;
      const seq = event(tx, "message.created", digest, audience, `{"message_id":"${digest}"}`, now);
      tx.query(
        `INSERT INTO messages(id, seq, chat_kind, chat_id, thread_id, reply_to, sender_id, kind,
                   body, selectors, refs, hops, priority, created_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,'digest',?8,'{}',?9,?10,'normal',?11)`,
      ).run(
        digest,
        seq,
        live.chat_kind,
        live.chat_id,
        live.thread_id,
        question,
        author,
        body,
        `[{"type":"collection","id":"${id}"}]`,
        hops,
        now,
      );
      tx.query(
        "INSERT INTO message_revisions(message_id, revision, body, created_at) VALUES (?1,0,?2,?3)",
      ).run(digest, body, now);
      // The asker now, by the full read rule: can it read both the question
      // and the digest? room for a wake?
      const canRead =
        tx
          .query<{ ok: number }, [string, string, string]>(
            `SELECT (SELECT COUNT(*) FROM messages m WHERE m.id IN (?1, ?2) AND ${canReadSql("m", "?3")}) = 2 AS ok`,
          )
          .get(question, digest, author)?.ok === 1;
      const active =
        tx
          .query<{ n: number }, [string]>(
            `SELECT COUNT(*) AS n FROM deliveries WHERE recipient_id=?1 AND attention='wake'
                   AND state IN ('pending','delivered','read') AND retired_at IS NULL`,
          )
          .get(author)?.n ?? 0;
      tx.query(
        `INSERT INTO deliveries(message_id, recipient_id, attention, reason, state, updated_at,
                   retired_at, retired_reason)
                 VALUES (?1,?2,?3,'digest','pending',?4,?5,CASE WHEN ?5 IS NULL THEN NULL ELSE 'access_revoked' END)`,
      ).run(digest, author, active >= wakeSlots ? "passive" : "wake", now, canRead ? null : now);
      tx.query("UPDATE collections SET digest_id=?2 WHERE id=?1").run(id, digest);
      // Logged last: the entry freezes the digest with its delivery.
      onEvent(tx, audience, "message.created", digest, now);
      return true;
    }),
  );
}
