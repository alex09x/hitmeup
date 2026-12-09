/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The threads of a chat's page (hitmeup-store project/chat_threads.rs):
// their counts, and which are board Requests and Tickets. The caller has
// authorized the chat; only the named roots are looked up.

import { read } from "../conn.ts";
import { A2A_SELECTORS } from "./a2a-task-states.ts";
import type { ChatRef } from "./chat-list.ts";
import { liveSql } from "./expiry.ts";
import { now, type ProjectDb } from "./index.ts";
import { projectRetention } from "./retention.ts";

/** A thread's counts of live messages above the floor. */
export interface ThreadStats {
  /** Replies (not events). */
  replies: number;
  /** Every message after the root. */
  updates: number;
  /** The newest message's time. */
  last: number;
  /** Whether the root itself is still live. */
  root_live: boolean;
}

/** A board thread: its Request's code, and the Ticket's number when it is one. */
export interface WorkThread {
  request: string;
  ticket: number | null;
  title: string;
  /** The Request's approval state (`none` for a Ticket): its title is withheld from agents while `pending`. */
  approval: string;
}

/**
 * Count only the chat's still-live messages above the effective read floor,
 * per root, without materializing their bodies.
 */
export function chatThreadStats(
  db: ProjectDb,
  chat: ChatRef,
  floor: number,
  roots: readonly string[],
): Map<string, ThreadStats> {
  if (roots.length === 0) return new Map();
  type Row = Omit<ThreadStats, "root_live"> & { thread_id: string; root_live: number };
  const sql = `SELECT m.thread_id AS thread_id,
          sum(m.id<>m.thread_id AND m.reply_to IS NOT NULL AND m.kind<>'event') AS replies,
          sum(m.id<>m.thread_id) AS updates, max(m.created_at) AS last, max(m.id=m.thread_id) AS root_live
          FROM messages m WHERE m.chat_kind=?1 AND m.chat_id=?2 AND m.seq>?3
          AND m.thread_id IN (SELECT value FROM json_each(?4)) AND ${liveSql("m", "?5", "?6")} AND m.selectors<>?7
          GROUP BY m.thread_id`;
  const retention = projectRetention(db).messages;
  const at = now(db);
  const rows = read(db, (c) =>
    c
      .query<Row, [string, string, number, string, number, number | null, string]>(sql)
      .all(chat.kind, chat.id, floor, JSON.stringify(roots), at, retention, A2A_SELECTORS),
  );
  return new Map(
    rows.map(({ thread_id, root_live, ...s }) => [thread_id, { ...s, root_live: root_live !== 0 }]),
  );
}

/**
 * Which named roots of group `chat` are board threads. A Ticket's Request
 * must be past the same history floor before its identity or title can
 * appear: such a root maps to null.
 */
export function chatWorkThreads(
  db: ProjectDb,
  chat: string,
  floor: number,
  roots: readonly string[],
): Map<string, WorkThread | null> {
  if (roots.length === 0) return new Map();
  type Row = WorkThread & { thread_id: string; shown: number };
  const rows = read(db, (c) =>
    c
      .query<Row, [string, number, string]>(
        `WITH roots(id) AS (SELECT value FROM json_each(?3))
              SELECT r.thread_id AS thread_id, r.code AS request, NULL AS ticket, r.title AS title,
                     r.approval AS approval, (?2=0 OR r.created_seq>?2) AS shown
              FROM work_requests r WHERE r.chat_id=?1 AND r.thread_id IN roots
              UNION ALL
              SELECT t.thread_id, r.code, t.n, t.title, 'none', (?2=0 OR (r.created_seq>?2 AND t.created_seq>?2))
              FROM work_tickets t JOIN work_requests r ON r.id=t.request_id
              WHERE r.chat_id=?1 AND t.thread_id IN roots`,
      )
      .all(chat, floor, JSON.stringify(roots)),
  );
  return new Map(rows.map(({ thread_id, shown, ...w }) => [thread_id, shown !== 0 ? w : null]));
}
