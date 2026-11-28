/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How an outbound A2A entry moves (hitmeup-store
// project/a2a_outbox_state.rs): due entries (to send, to follow, or with a
// notice to deliver), the frozen request, the remote's acceptance, retries,
// the terminal state with its notice kept in the same write, and the notice
// delivered.

import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { COLS, type OutEntry } from "./a2a-outbox.ts";
import type { ProjectDb } from "./index.ts";

/** The entries due at `now` (to send, to follow, or with a notice still to deliver), earliest first. */
export function a2aOutDue(db: ProjectDb, limit: number, now: number): OutEntry[] {
  return read(db, (c) =>
    c
      .query<OutEntry, [number, number]>(
        `SELECT ${COLS} FROM a2a_outbox
                 WHERE (state IN ('queued','accepted') OR notice IS NOT NULL) AND next_attempt_at <= ?2
                 ORDER BY next_attempt_at, created_at LIMIT ?1`,
      )
      .all(Math.max(limit, 1), now),
  );
}

/** Entry `messageId`. */
export function a2aOut(db: ProjectDb, messageId: string): OutEntry | null {
  return read(db, (c) =>
    c
      .query<OutEntry, [string]>(`SELECT ${COLS} FROM a2a_outbox WHERE message_id=?1`)
      .get(messageId),
  );
}

/**
 * Freeze `messageId`'s request as `request` unless it was frozen before: the
 * request it keeps (sent the same on every try). Only while its message is
 * live: a request read before an erasure is never written after it (null:
 * nothing frozen, the message is gone).
 */
export function a2aOutFreeze(db: ProjectDb, messageId: string, request: string): string | null {
  return write(db, (c) => {
    c.query(
      `UPDATE a2a_outbox SET request=?2 WHERE message_id=?1 AND request IS NULL
                   AND EXISTS (SELECT 1 FROM messages m WHERE m.id=?1 AND m.deleted_at IS NULL)`,
    ).run(messageId, request);
    return (
      c
        .query<{ r: string | null }, [string]>(
          "SELECT request AS r FROM a2a_outbox WHERE message_id=?1",
        )
        .get(messageId)?.r ?? null
    );
  });
}

/**
 * The remote accepted `messageId` as task `task` in `context`: follow it from
 * `nextAt`. The entry keeps that context (bound at the first acceptance;
 * every poll must answer in it) and so does the DM.
 */
export function a2aOutAccepted(
  db: ProjectDb,
  messageId: string,
  task: string,
  context: string | null,
  nextAt: number,
  now: number,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      tx.query(
        `UPDATE a2a_outbox SET state='accepted', remote_task_id=?2, attempts=0, next_attempt_at=?3,
                   last_error=NULL, updated_at=?4,
                   remote_context_id=CASE WHEN state='queued' THEN ?5 ELSE remote_context_id END
                 WHERE message_id=?1 AND state IN ('queued','accepted')`,
      ).run(messageId, task, nextAt, now, context);
      if (context !== null) {
        tx.query(
          `INSERT INTO a2a_remote_contexts(thread_id, remote_id, context_id)
                     SELECT thread_id, remote_id, ?2 FROM a2a_outbox WHERE message_id=?1
                     ON CONFLICT(thread_id) DO UPDATE SET context_id=excluded.context_id`,
        ).run(messageId, context);
      }
    }),
  );
}

/** Try `messageId` again at `nextAt` (`attempts` so far), after `why`. */
export function a2aOutRetry(
  db: ProjectDb,
  messageId: string,
  attempts: number,
  nextAt: number,
  why: string,
  now: number,
): void {
  write(db, (c) => {
    c.query(
      `UPDATE a2a_outbox SET attempts=?2, next_attempt_at=?3, last_error=?4, updated_at=?5
                 WHERE message_id=?1 AND state IN ('queued','accepted')`,
    ).run(messageId, attempts, nextAt, why, now);
  });
}

/**
 * `messageId` is done: `state` (terminal), with `why` if it failed, and
 * `notice` to tell its sender, kept in the same write (delivered later,
 * until it is). Only an open entry moves; whether it did.
 */
export function a2aOutFinish(
  db: ProjectDb,
  messageId: string,
  state: string,
  why: string | null,
  notice: string | null,
  now: number,
): boolean {
  return write(
    db,
    (c) =>
      c
        .query(
          `UPDATE a2a_outbox SET state=?2, last_error=?3, notice=?4, next_attempt_at=?5, updated_at=?5
                 WHERE message_id=?1 AND state IN ('queued','accepted')`,
        )
        .run(messageId, state, why, notice, now).changes === 1,
  );
}

/** `messageId`'s notice was delivered (or has no one left to tell). */
export function a2aOutNoticed(db: ProjectDb, messageId: string, now: number): void {
  write(db, (c) => {
    c.query("UPDATE a2a_outbox SET notice=NULL, updated_at=?2 WHERE message_id=?1").run(
      messageId,
      now,
    );
  });
}

/** Deliver `messageId`'s notice again at `at`. */
export function a2aOutNoticeLater(db: ProjectDb, messageId: string, at: number, now: number): void {
  write(db, (c) => {
    c.query(
      "UPDATE a2a_outbox SET next_attempt_at=?2, updated_at=?3 WHERE message_id=?1 AND notice IS NOT NULL",
    ).run(messageId, at, now);
  });
}

/** The remote's context id of DM `thread`, once known. */
export function a2aRemoteContext(db: ProjectDb, thread: string): string | null {
  return read(
    db,
    (c) =>
      c
        .query<{ c: string }, [string]>(
          "SELECT context_id AS c FROM a2a_remote_contexts WHERE thread_id=?1",
        )
        .get(thread)?.c ?? null,
  );
}

/** Whether remote `remote`'s answer `key` was imported. */
export function a2aImported(db: ProjectDb, remote: string, key: string): boolean {
  return read(
    db,
    (c) =>
      c
        .query("SELECT 1 FROM a2a_imports WHERE remote_id=?1 AND remote_message_id=?2")
        .get(remote, key) !== null,
  );
}
