/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Changing a sent message (hitmeup-store project/edits.rs): edit (a new
// revision), delete (a tombstone: the body and every revision are erased,
// deliveries retire), pins, and the per-recipient delivery trace. Each
// change is an event. Who may do what is decided by the caller; these only
// check the message is still there.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { lookup, type Once, type OpRecord, record } from "../ops.ts";
import { immediate } from "../tx.ts";
import { event } from "./events.ts";
import { liveNow, liveSql } from "./expiry.ts";
import { BY_RETENTION } from "./group-log.ts";
import type { ProjectDb } from "./index.ts";
import { projectRetentionTx } from "./retention.ts";

/** One recipient's state for a trace. */
export interface TraceRow {
  recipient_id: string;
  attention: string;
  reason: string | null;
  state: string;
  read_at: number | null;
  acked_at: number | null;
  retired: string | null;
  /** The session holding it now, and until when (ms). */
  lease: { session: string; until: number } | null;
  /** The session that took it last (kept after the lease ends). */
  handled_by: string | null;
}

/** A pin. */
export interface Pin {
  message_id: string;
  pinned_by: string;
  pinned_at: number;
}

type Chat = { chat_kind: string; chat_id: string };

/** The chat of a live (not deleted) message, else null. */
function liveChat(c: Database, id: string): Chat | null {
  return c
    .query<Chat, [string]>(
      "SELECT chat_kind, chat_id FROM messages WHERE id=?1 AND deleted_at IS NULL",
    )
    .get(id);
}

const audience = (chat: Chat) => `${chat.chat_kind}:${chat.chat_id}`;

/**
 * Replace the body of a live message: a new revision, `edited_at`, and a
 * `message.edited` event, guarded by an `Idempotency-Key` record when `op`
 * is given. Mentions keep their frozen resolution: an edit never wakes
 * anyone again. `not_found` if the message is missing, deleted or gone.
 */
export function editMessage(
  db: ProjectDb,
  id: string,
  body: string,
  now: number,
  op: OpRecord | null = null,
): Once<null> {
  return write(db, (c) =>
    immediate(c, (tx): Once<null> => {
      if (op !== null) {
        const replayed = lookup(tx, op, now);
        if (replayed !== null) return { replayed };
      }
      const chat = liveChat(tx, id);
      // Past its ttl or retention it is gone, cleaned up or not.
      if (chat === null || !liveNow(tx, id, now)) throw new StoreError({ kind: "not_found" });
      const rev =
        tx
          .query<{ r: number }, [string]>(
            "SELECT COALESCE(MAX(revision), 0) + 1 AS r FROM message_revisions WHERE message_id=?1",
          )
          .get(id)?.r ?? 1;
      tx.query(
        "INSERT INTO message_revisions(message_id, revision, body, created_at) VALUES (?1,?2,?3,?4)",
      ).run(id, rev, body, now);
      tx.query("UPDATE messages SET body=?2, edited_at=?3 WHERE id=?1").run(id, body, now);
      event(
        tx,
        "message.edited",
        id,
        audience(chat),
        `{"message_id":"${id}","revision":${rev}}`,
        now,
      );
      if (op !== null) record(tx, op);
      return { done: null };
    }),
  );
}

/**
 * Tombstone a live message, guarded by an `Idempotency-Key` record when `op`
 * is given. Stored replies of earlier sends and edits of the message keep
 * their status and identity but lose the body and refs: they show
 * `tombstone` (JSON) as `deleted` instead.
 */
export function deleteMessage(
  db: ProjectDb,
  id: string,
  by: string,
  now: number,
  op: OpRecord | null = null,
  shown: string = tombstone(by, now),
): Once<null> {
  return write(db, (c) =>
    immediate(c, (tx): Once<null> => {
      if (op !== null) {
        const replayed = lookup(tx, op, now);
        if (replayed !== null) return { replayed };
      }
      const chat = liveChat(tx, id);
      if (chat === null) throw new StoreError({ kind: "not_found" });
      deleteTx(tx, id, by, now, shown, chat);
      if (op !== null) record(tx, op);
      return { done: null };
    }),
  );
}

/**
 * The cleanup's delete: only if, inside this transaction, the message is
 * still gone by the retention rule (a pin or a policy change made meanwhile
 * wins). True if it was deleted.
 */
export function expireMessage(db: ProjectDb, id: string, now: number): boolean {
  return write(db, (c) => immediate(c, (tx) => expireTx(tx, id, now)));
}

/** The number of revisions a message has had (1 = never edited). */
export function revisionCount(db: ProjectDb, id: string): number {
  return read(
    db,
    (c) =>
      c
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM message_revisions WHERE message_id=?1",
        )
        .get(id)?.n ?? 0,
  );
}

/**
 * Pin or unpin a live message in its chat. Pinning twice or unpinning an
 * unpinned message changes nothing and writes no event. Whether it changed.
 */
export function setPinned(
  db: ProjectDb,
  id: string,
  pinned: boolean,
  by: string,
  now: number,
): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const chat = liveChat(tx, id);
      if (chat === null) throw new StoreError({ kind: "not_found" });
      // A pin spares a message from retention: never one already gone.
      if (pinned && !liveNow(tx, id, now)) throw new StoreError({ kind: "not_found" });
      const { changes } = pinned
        ? tx
            .query(
              "INSERT OR IGNORE INTO pins(chat_kind, chat_id, message_id, pinned_by, pinned_at) VALUES (?1,?2,?3,?4,?5)",
            )
            .run(chat.chat_kind, chat.chat_id, id, by, now)
        : tx.query("DELETE FROM pins WHERE message_id=?1").run(id);
      if (changes > 0) {
        const payload = `{"message_id":"${id}","pinned":${pinned},"by":"${by}"}`;
        event(tx, "message.pinned", id, audience(chat), payload, now);
      }
      return changes > 0;
    }),
  );
}

/** Pins of a chat, newest first. */
export function pins(db: ProjectDb, chatKind: string, chatId: string): Pin[] {
  return read(db, (c) =>
    c
      .query<Pin, [string, string]>(
        `SELECT message_id, pinned_by, pinned_at FROM pins WHERE chat_kind=?1 AND chat_id=?2
                 ORDER BY pinned_at DESC, message_id DESC`,
      )
      .all(chatKind, chatId),
  );
}

/**
 * Every recipient's delivery of a message at `now`. A lease is given only
 * while it still holds (not lapsed, its session not ended or expired, the
 * delivery neither acknowledged nor retired), whether or not the sweep ran.
 */
export function trace(db: ProjectDb, id: string, now: number): TraceRow[] {
  type Row = Omit<TraceRow, "lease"> & { lease: string | null; until: number | null };
  return read(db, (c) =>
    c
      .query<Row, [string, number]>(
        `SELECT d.recipient_id AS recipient_id, d.attention AS attention, d.reason AS reason, d.state AS state,
                        d.read_at AS read_at, d.acked_at AS acked_at, d.retired_reason AS retired,
                        CASE WHEN d.lease_expires_at > ?2 AND d.retired_at IS NULL
                                  AND d.state <> 'acked' AND s.id IS NOT NULL
                                  AND s.ended_at IS NULL AND s.token_expires_at > ?2
                             THEN d.lease_session_id END AS lease,
                        d.lease_expires_at AS until, d.handled_by AS handled_by
                 FROM deliveries d LEFT JOIN sessions s ON s.id = d.lease_session_id
                 WHERE d.message_id=?1 ORDER BY d.recipient_id`,
      )
      .all(id, now)
      .map(({ lease, until, ...r }) => ({
        ...r,
        lease: lease !== null && until !== null ? { session: lease, until } : null,
      })),
  );
}

/** The tombstone shown in place of a deleted message's body: `{"by": …, "at": RFC 3339}`. */
export function tombstone(by: string, now: number): string {
  const escaped = by.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return `{"by":"${escaped}","at":"${rfc3339(now)}"}`;
}

const pad = (n: number, w: number) => String(n).padStart(w, "0");

/** Unix ms → RFC 3339 UTC with milliseconds (days from civil, Howard Hinnant's algorithm). */
export function rfc3339(ms: number): string {
  const days = Math.floor(ms / 86_400_000);
  const rem = ms - days * 86_400_000;
  const z = days + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.trunc(
    (doe - Math.trunc(doe / 1460) + Math.trunc(doe / 36_524) - Math.trunc(doe / 146_096)) / 365,
  );
  const doy = doe - (365 * yoe + Math.trunc(yoe / 4) - Math.trunc(yoe / 100));
  const mp = Math.trunc((5 * doy + 2) / 153);
  const d = doy - Math.trunc((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  const [h, mi, s, milli] = [
    Math.trunc(rem / 3_600_000),
    Math.trunc(rem / 60_000) % 60,
    Math.trunc(rem / 1000) % 60,
    rem % 1000,
  ];
  return `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}T${pad(h, 2)}:${pad(mi, 2)}:${pad(s, 2)}.${pad(milli, 3)}Z`;
}

/**
 * expireMessage inside the caller's transaction: deleted only if, in this
 * transaction, it is still gone by the retention rule.
 */
export function expireTx(tx: Database, id: string, now: number): boolean {
  // The policy as of this transaction: an extension committed after the
  // cleanup's selection wins.
  const p = projectRetentionTx(tx);
  const gone = tx
    .query(
      `SELECT 1 FROM messages m WHERE m.id=?1 AND m.deleted_at IS NULL AND NOT ${liveSql("m", "?2", "?3")}`,
    )
    .get(id, now, p.messages);
  if (gone === null) return false;
  const chat = liveChat(tx, id);
  if (chat === null) throw new StoreError({ kind: "not_found" });
  deleteTx(tx, id, BY_RETENTION, now, tombstone(BY_RETENTION, now), chat);
  return true;
}

/**
 * A replica's copy erased because its owner deleted or expired it, inside
 * the caller's transaction; whether a live copy was there.
 */
export function deleteCopyTx(tx: Database, id: string, by: string, now: number): boolean {
  const chat = liveChat(tx, id);
  if (chat === null) return false;
  deleteTx(tx, id, by, now, tombstone(by, now), chat);
  return true;
}

/** The deletion itself, inside the caller's transaction. */
function deleteTx(
  tx: Database,
  id: string,
  by: string,
  now: number,
  shown: string,
  chat: Chat,
): void {
  // The text of the proposal that made it (a post through a link) goes with
  // it (proposal_proof.rs redact_tx); its intent stays.
  tx.query(
    "UPDATE fed_proposals SET request = json_remove(request, '$.body') WHERE message_id=?1 AND json_valid(request)",
  ).run(id);
  // A send reply has the message under `message`; an edit reply is the
  // message itself. The tombstone keeps the wire shape.
  for (const path of ["$.message", "$"]) {
    tx.query(
      `UPDATE operations SET response = json_set(response,
                   '${path}.body', json('null'), '${path}.refs', json('[]'),
                   '${path}.deleted', json(?2), '${path}.pinned', json('false'),
                   '${path}.attachments', json((SELECT json_group_array(json_set(value, '$.expired', json('true')))
                                         FROM json_each(response, '${path}.attachments'))))
                 WHERE json_valid(response) AND json_extract(response, '${path}.id') = ?1`,
    ).run(id, shown);
  }
  tx.query(
    "UPDATE messages SET body=NULL, refs=NULL, deleted_at=?2, deleted_by=?3 WHERE id=?1",
  ).run(id, now, by);
  tx.query("DELETE FROM message_revisions WHERE message_id=?1").run(id);
  tx.query("DELETE FROM pins WHERE message_id=?1").run(id);
  // A request frozen for a remote A2A agent keeps no payload.
  tx.query(
    `UPDATE a2a_outbox SET request = CASE WHEN json_valid(request)
           THEN json_set(json_remove(request, '$.text', '$.files'), '$.erased', json('true'))
           ELSE '{"erased":true}' END
         WHERE message_id=?1 AND request IS NOT NULL`,
  ).run(id);
  // The files go with the message (their bytes once nothing else needs them).
  tx.query("UPDATE attachments SET expired_at=?2 WHERE message_id=?1 AND expired_at IS NULL").run(
    id,
    now,
  );
  tx.query("INSERT INTO tombstones(message_id, deleted_by, deleted_at) VALUES (?1,?2,?3)").run(
    id,
    by,
    now,
  );
  tx.query(
    `UPDATE deliveries SET retired_at=?2, retired_reason='deleted', updated_at=?2
         WHERE message_id=?1 AND retired_at IS NULL AND state IN ('pending','delivered','read')`,
  ).run(id, now);
  event(tx, "message.deleted", id, audience(chat), `{"message_id":"${id}","by":"${by}"}`, now);
}
