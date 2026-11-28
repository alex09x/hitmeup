/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What retention allows to be seen NOW (hitmeup-store project/expiry.rs):
// one rule, used by every read and by the cleanup, so expiry is immediate
// whether or not the cleanup ran.
//
// - A message is gone at its ttl (`expires_at`), or, unless pinned, at
//   `created_at` + its chat's effective message retention.
// - Its files are gone with it, or at `created_at` + the effective
//   attachment retention, whichever comes first.
// - A gone message reads as a tombstone by `retention` (no body, no files);
//   the cleanup later makes that durable.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import { BY_RETENTION } from "./group-log.ts";
import { now as clockNow, type ProjectDb } from "./index.ts";
import type { Message } from "./message-types.ts";
import { effectiveRetention, projectRetentionTx } from "./retention.ts";

/**
 * The effective lifetime (ms, NULL = forever) of `field` (`messages_ms` or
 * `attachments_ms`) for message alias `m`: the shorter of its chat's and the
 * project's (`proj`, a parameter).
 */
function effectiveSql(m: string, field: string, proj: string): string {
  return `(SELECT CASE WHEN cr.${field} IS NULL THEN ${proj} WHEN ${proj} IS NULL THEN cr.${field}
                      ELSE MIN(cr.${field}, ${proj}) END
          FROM (SELECT 1) LEFT JOIN chat_retention cr ON cr.chat_kind=${m}.chat_kind AND cr.chat_id=${m}.chat_id)`;
}

/**
 * SQL: message alias `m` is live at `now` (a parameter), with the project's
 * message retention in parameter `proj`.
 */
export function liveSql(m: string, now: string, proj: string): string {
  const eff = effectiveSql(m, "messages_ms", proj);
  return `(${m}.deleted_at IS NULL AND (${m}.expires_at IS NULL OR ${m}.expires_at > ${now})
          AND (EXISTS (SELECT 1 FROM pins pp WHERE pp.message_id=${m}.id) OR ${eff} IS NULL
               OR ${m}.created_at + ${eff} > ${now}))`;
}

/**
 * SQL: attachment alias `a` of message alias `m` is readable at `now`: not
 * expired, its message live, within the attachment retention (`projAtt`).
 */
export function fileLiveSql(
  a: string,
  m: string,
  now: string,
  projMsg: string,
  projAtt: string,
): string {
  const eff = effectiveSql(m, "attachments_ms", projAtt);
  return `(${a}.expired_at IS NULL AND ${liveSql(m, now, projMsg)} AND (${eff} IS NULL OR ${m}.created_at + ${eff} > ${now}))`;
}

/**
 * SQL: principal `who` (a parameter) may read message alias `m` now, by the
 * server's read rule minus the credential scope: active; an auditor; anyone
 * in #all; a DM participant; in a group, a non-sponsor seat (from_join:
 * joined before the message), and for an agent its owner's seat too.
 */
export function canReadSql(m: string, who: string): string {
  return `(EXISTS (SELECT 1 FROM principals rp WHERE rp.id=${who} AND rp.removed_at IS NULL AND (
            (${m}.chat_kind='dm' AND EXISTS (SELECT 1 FROM dm_threads t
                 WHERE t.id=${m}.chat_id AND instr(t.participants, ${who}) > 0))
            OR (${m}.chat_kind='group' AND NOT EXISTS (SELECT 1 FROM groups g WHERE g.id=${m}.chat_id))
            OR (${m}.chat_kind='group' AND (rp.audit=1 OR EXISTS (
                 SELECT 1 FROM group_members gm JOIN groups g ON g.id=gm.group_id
                 WHERE gm.group_id=${m}.chat_id AND gm.principal_id=${who} AND gm.left_at IS NULL
                   AND gm.role <> 'sponsor' AND (g.history <> 'from_join' OR ${m}.seq > gm.joined_seq)))
               AND (rp.kind='human' OR EXISTS (
                 SELECT 1 FROM ownership o
                   JOIN principals op ON op.account_id=o.owner_account_id AND op.removed_at IS NULL
                   JOIN group_members ogm ON ogm.principal_id=op.id AND ogm.group_id=${m}.chat_id
                        AND ogm.left_at IS NULL
                   JOIN groups og ON og.id=ogm.group_id
                 WHERE o.agent_id=${who} AND o.until IS NULL
                   AND (og.history <> 'from_join' OR ${m}.seq > ogm.joined_seq))))
            OR (${m}.chat_kind='dm' AND rp.audit=1))))`;
}

/**
 * Whether message `id` is live at `now` by the one rule, read inside the
 * caller's transaction: mutations (edit, pin, take, ack) decide with it.
 */
export function liveNow(c: Database, id: string, now: number): boolean {
  const proj = projectRetentionTx(c).messages;
  return (
    c
      .query(`SELECT 1 FROM messages m WHERE m.id=?1 AND ${liveSql("m", "?2", "?3")}`)
      .get(id, now, proj) !== null
  );
}

/** Whether a message is pinned (edits.rs). */
export function isPinned(db: ProjectDb, id: string): boolean {
  return read(db, (c) => c.query("SELECT 1 FROM pins WHERE message_id=?1").get(id) !== null);
}

function earliest(a: number | null, b: number | null): number | null {
  if (a !== null && b !== null) return Math.min(a, b);
  return a ?? b;
}

/** When message `m` stops being readable, if ever. */
export function messageGoneAt(db: ProjectDb, m: Message): number | null {
  const r = effectiveRetention(db, m.chat_kind, m.chat_id);
  const byRetention = r.messages !== null && !isPinned(db, m.id) ? m.created_at + r.messages : null;
  return earliest(m.expires_at, byRetention);
}

/** When the files of message `m` stop being readable, if ever. */
export function filesGoneAt(db: ProjectDb, m: Message): number | null {
  const r = effectiveRetention(db, m.chat_kind, m.chat_id);
  const own = r.attachments === null ? null : m.created_at + r.attachments;
  return earliest(messageGoneAt(db, m), own);
}

/** Whether the files of message `m` may be read now. */
export function filesReadable(db: ProjectDb, m: Message): boolean {
  const t = filesGoneAt(db, m);
  return m.deleted_at === null && (t === null || t > clockNow(db));
}

/**
 * `m` as it may be seen now: past its retention, a tombstone by retention,
 * whether or not the cleanup has run.
 */
export function settle(db: ProjectDb, m: Message): Message {
  if (m.deleted_at !== null) return m;
  const t = messageGoneAt(db, m);
  if (t === null || t > clockNow(db)) return m;
  return { ...m, body: null, refs: null, deleted_at: t, deleted_by: BY_RETENTION };
}
