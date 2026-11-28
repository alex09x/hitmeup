/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a member's chat list is made of (hitmeup-store project/chat_list.rs),
// each read by an index and never through another member's data: the
// principal's own seats and DMs, a chat's newest message it may see, and its
// open wake deliveries.
//
// Visibility is applied in the query, before any limit: the one live rule
// (expiry liveSql: not deleted, not past its ttl, not past the chat's or
// project's retention unless pinned) and after the caller's `floor` (the seq
// a `from_join` seat starts after). Each newest candidate is still settled
// (message()) as before.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import { liveSql } from "./expiry.ts";
import type { GroupMember } from "./groups.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { message } from "./message-reads.ts";
import type { Message } from "./message-types.ts";
import { projectRetention } from "./retention.ts";

/** A chat: its kind (`group`, `dm`) and id. */
export interface ChatRef {
  kind: string;
  id: string;
}

/** A seat of a principal, with its group. */
export interface Seat {
  group_id: string;
  seat: GroupMember;
}

/** No upper bound on a seq. */
const TOP = Number.MAX_SAFE_INTEGER;

/** A Ticket never exposes its parent Request from before the effective floor. */
const workFloorSql = (floor: string) =>
  `(${floor}=0 OR (NOT EXISTS (SELECT 1 FROM work_requests wr
        WHERE wr.thread_id=m.thread_id AND wr.created_seq<=${floor})
        AND NOT EXISTS (SELECT 1 FROM work_tickets wt JOIN work_requests wr ON wr.id=wt.request_id
        WHERE wt.thread_id=m.thread_id AND (wt.created_seq<=${floor} OR wr.created_seq<=${floor}))))`;

type SeatRow = GroupMember & { group_id: string };
const SEAT = "SELECT group_id, principal_id, role, joined_at, joined_seq FROM group_members";
const seat = ({ group_id, ...m }: SeatRow): Seat => ({ group_id, seat: m });

/** Index DM thread `id`'s participants (`dm_members`), in the transaction that makes it. */
export function dmMembersTx(c: Database, id: string, ids: readonly string[]): void {
  const add = c.query("INSERT OR IGNORE INTO dm_members(thread_id, principal_id) VALUES (?1,?2)");
  for (const p of ids) add.run(id, p);
}

/** `principal`'s active seat in group `groupId`, if any. */
export function seatOf(db: ProjectDb, groupId: string, principal: string): GroupMember | null {
  const row = read(db, (c) =>
    c
      .query<SeatRow, [string, string]>(
        `${SEAT} WHERE group_id=?1 AND principal_id=?2 AND left_at IS NULL`,
      )
      .get(groupId, principal),
  );
  return row === null ? null : seat(row).seat;
}

/** `principal`'s active seats, by group id. */
export function seatsOf(db: ProjectDb, principal: string): Seat[] {
  return read(db, (c) =>
    c
      .query<SeatRow, [string]>(
        `${SEAT} WHERE principal_id=?1 AND left_at IS NULL ORDER BY group_id`,
      )
      .all(principal)
      .map(seat),
  );
}

/** The DM threads `principal` takes part in. */
export function dmThreadsOf(db: ProjectDb, principal: string): string[] {
  return read(db, (c) =>
    c
      .query<{ thread_id: string }, [string]>(
        "SELECT thread_id FROM dm_members WHERE principal_id=?1 ORDER BY thread_id",
      )
      .all(principal)
      .map((r) => r.thread_id),
  );
}

/**
 * The newest message of `chat` the caller may see now (after `floor`), if
 * any: the live ones (pins are spared ordinary retention, not their own ttl)
 * are paged, newest first, until one settles as visible or none is left.
 */
export function lastVisible(db: ProjectDb, chat: ChatRef, floor: number): Message | null {
  const now = clock(db);
  const proj = projectRetention(db).messages;
  const sql = `SELECT m.id AS id, m.seq AS seq FROM messages m WHERE m.chat_kind=?1 AND m.chat_id=?2 AND ${liveSql("m", "?3", "?4")}
               AND m.seq > ?5 AND m.seq < ?6 AND ${workFloorSql("?5")} ORDER BY m.seq DESC LIMIT 50`;
  let below = TOP;
  for (;;) {
    const page = read(db, (c) =>
      c
        .query<
          { id: string; seq: number },
          [string, string, number, number | null, number, number]
        >(sql)
        .all(chat.kind, chat.id, now, proj, floor, below),
    );
    const last = page.at(-1);
    if (last === undefined) return null;
    for (const { id } of page) {
      const m = message(db, id);
      if (m !== null && m.deleted_at === null) return m;
    }
    below = last.seq;
  }
}

/**
 * How many of `recipient`'s open wake deliveries (not acked, not retired) in
 * `chat` are of messages it may see now (after `floor`), counting at most
 * `cap + 1` (so more than `cap` shows).
 */
export function openWakesIn(
  db: ProjectDb,
  recipient: string,
  chat: ChatRef,
  floor: number,
  cap: number,
): number {
  return deliveryCount(db, recipient, chat, floor, cap, "d.attention='wake' AND d.state<>'acked'");
}

/** One page of a chat's messages after `floor` and below `before`, oldest first. */
export function readableChatPage(
  db: ProjectDb,
  chat: ChatRef,
  floor: number,
  before: number | null,
  limit: number,
): Message[] {
  const ids = read(db, (c) =>
    c
      .query<{ id: string }, [string, string, number, number, number]>(
        `SELECT m.id AS id FROM messages m WHERE m.chat_kind=?1 AND m.chat_id=?2
              AND m.seq>?3 AND m.seq<?4 AND ${workFloorSql("?3")} ORDER BY m.seq DESC LIMIT ?5`,
      )
      .all(chat.kind, chat.id, floor, before ?? TOP, limit),
  );
  return ids
    .reverse()
    .map(({ id }) => message(db, id))
    .filter((m): m is Message => m !== null);
}

/**
 * How many messages of `chat` `recipient` may see now and has not read,
 * counting at most `cap + 1`: its own and the board's events are not unread.
 */
export function unreadIn(
  db: ProjectDb,
  recipient: string,
  chat: ChatRef,
  floor: number,
  cap: number,
): number {
  return deliveryCount(
    db,
    recipient,
    chat,
    floor,
    cap,
    "d.read_at IS NULL AND d.acked_at IS NULL AND m.sender_id<>?1 AND NOT (m.kind='event' AND CASE WHEN json_valid(m.selectors) THEN COALESCE(json_type(m.selectors,'$.work')='true',0) ELSE 0 END)",
  );
}

function deliveryCount(
  db: ProjectDb,
  recipient: string,
  chat: ChatRef,
  floor: number,
  cap: number,
  filter: string,
): number {
  const now = clock(db);
  const proj = projectRetention(db).messages;
  const sql = `SELECT COUNT(*) AS n FROM (SELECT 1 FROM deliveries d JOIN messages m ON m.id = d.message_id
               WHERE d.recipient_id=?1 AND ${filter} AND d.retired_at IS NULL AND m.chat_kind=?2 AND m.chat_id=?3
                 AND ${liveSql("m", "?4", "?5")} AND m.seq > ?6 AND ${workFloorSql("?6")} LIMIT ?7)`;
  return read(
    db,
    (c) =>
      c
        .query<{ n: number }, [string, string, string, number, number | null, number, number]>(sql)
        .get(recipient, chat.kind, chat.id, now, proj, floor, Math.max(cap, 0) + 1)?.n ?? 0,
  );
}
