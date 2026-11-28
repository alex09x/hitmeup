/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Outbound webhooks, group event exports (hitmeup-store
// project/webhooks.rs): each follows the event log from its cursor, in
// order. A delivered (or skipped) event moves the cursor; a failed one keeps
// it and backs off. A webhook is `active`, `paused` or `dead`; only an active
// one is delivered, and `resume` makes it active again from where it
// stopped.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { audit } from "./principals.ts";

export interface Webhook {
  id: string;
  name: string;
  url: string;
  secret: string;
  chat_kind: string;
  chat_id: string;
  /** Event types, comma-separated (`message.created`). */
  events: string;
  cursor: number;
  attempts: number;
  next_at: number;
  last_error: string | null;
  delivered: number;
  created_by: string;
  created_at: number;
  /** `active`, `paused` or `dead`. */
  state: string;
  /** When the current run of failures began. */
  failing_since: number | null;
}

/** How a stopped webhook stays: the owner resumes a paused one. */
export type Stopped = "paused" | "dead";

const COLS =
  "id, name, url, secret, chat_kind, chat_id, events, cursor, attempts, next_at, last_error, delivered, created_by, created_at, state, failing_since";

const one = (c: Database, sql: string, id: string) =>
  c.query<Webhook, [string]>(`SELECT ${COLS} ${sql}`).get(id);

/** An active human owner or admin. */
function mayExportTx(c: Database, id: string): boolean {
  return (
    c
      .query(
        `SELECT 1 FROM principals WHERE id=?1 AND kind='human' AND removed_at IS NULL
           AND role IN ('owner','admin')`,
      )
      .get(id) !== null
  );
}

/**
 * Add a webhook; its cursor starts at the end of the event log (only events
 * after now are sent). One transaction: the creator's grant (an active human
 * owner or admin, else `forbidden`), the cursor, the row and the audit
 * entry; nothing stays if any fails.
 */
export function insertWebhook(db: ProjectDb, w: Webhook): Webhook {
  return write(db, (c) =>
    immediate(c, (tx) => {
      if (!mayExportTx(tx, w.created_by)) throw new StoreError({ kind: "forbidden" });
      const end =
        tx.query<{ n: number }, []>("SELECT COALESCE(MAX(seq), 0) AS n FROM events").get()?.n ?? 0;
      const fresh: Webhook = {
        ...w,
        cursor: end,
        attempts: 0,
        next_at: 0,
        last_error: null,
        delivered: 0,
        state: "active",
        failing_since: null,
      };
      tx.query(
        `INSERT INTO webhooks(${COLS}) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)`,
      ).run(
        fresh.id,
        fresh.name,
        fresh.url,
        fresh.secret,
        fresh.chat_kind,
        fresh.chat_id,
        fresh.events,
        fresh.cursor,
        fresh.attempts,
        fresh.next_at,
        fresh.last_error,
        fresh.delivered,
        fresh.created_by,
        fresh.created_at,
        fresh.state,
        fresh.failing_since,
      );
      audit(tx, fresh.created_by, "create_webhook", fresh.id, fresh.url, fresh.created_at);
      return fresh;
    }),
  );
}

/** Whether principal `id` may hold an export grant now (an active human owner or admin). */
export function mayExport(db: ProjectDb, id: string): boolean {
  return read(db, (c) => mayExportTx(c, id));
}

/** Live webhooks, oldest first. */
export function webhooks(db: ProjectDb): Webhook[] {
  return read(db, (c) =>
    c
      .query<Webhook, []>(
        `SELECT ${COLS} FROM webhooks WHERE deleted_at IS NULL ORDER BY created_at, id`,
      )
      .all(),
  );
}

/** One live webhook. */
export function webhook(db: ProjectDb, id: string): Webhook | null {
  return read(db, (c) => one(c, "FROM webhooks WHERE id=?1 AND deleted_at IS NULL", id));
}

/** Delete a webhook (by `actor`, audited); whether one was live. */
export function deleteWebhook(db: ProjectDb, id: string, actor: string, now: number): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const { changes } = tx
        .query("UPDATE webhooks SET deleted_at=?2 WHERE id=?1 AND deleted_at IS NULL")
        .run(id, now);
      if (changes > 0) audit(tx, actor, "delete_webhook", id, "", now);
      return changes > 0;
    }),
  );
}

/**
 * An event was delivered (or isn't for this webhook): move the cursor to
 * `to`. Only from cursor `from` (a concurrent run that moved it wins).
 */
export function webhookAdvance(
  db: ProjectDb,
  id: string,
  from: number,
  to: number,
  delivered: boolean,
): boolean {
  return write(
    db,
    (c) =>
      c
        .query(
          `UPDATE webhooks SET cursor=?3, attempts=0, next_at=0, last_error=NULL,
                   failing_since=NULL, delivered=delivered + ?4
                 WHERE id=?1 AND cursor=?2 AND deleted_at IS NULL AND state='active'`,
        )
        .run(id, from, to, delivered ? 1 : 0).changes > 0,
  );
}

/**
 * A delivery failed (transiently): keep the cursor, count the attempt and
 * retry after `backoff(attempts so far)` ms from `now`. The webhook as it is
 * now, or null when none is live.
 */
export function webhookFailed(
  db: ProjectDb,
  id: string,
  now: number,
  backoff: (attempts: number) => number,
  error: string,
): Webhook | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const live = tx
        .query<{ attempts: number }, [string]>(
          "SELECT attempts FROM webhooks WHERE id=?1 AND deleted_at IS NULL",
        )
        .get(id);
      if (live === null) return null;
      tx.query(
        `UPDATE webhooks SET attempts=attempts + 1, next_at=?2, last_error=?3,
                   failing_since=COALESCE(failing_since, ?4)
                 WHERE id=?1`,
      ).run(id, now + backoff(live.attempts), error, now);
      return one(tx, "FROM webhooks WHERE id=?1", id);
    }),
  );
}

/** Stop delivering `id`: `paused` (the owner resumes it) or `dead`. */
export function webhookStop(db: ProjectDb, id: string, state: Stopped, error: string): void {
  write(db, (c) => {
    c.query("UPDATE webhooks SET state=?2, last_error=?3 WHERE id=?1 AND deleted_at IS NULL").run(
      id,
      state,
      error,
    );
  });
}

/**
 * Make `id` active again (by `actor`, audited), retrying at once from where
 * it stopped; whether a live webhook was there.
 */
export function webhookResume(db: ProjectDb, id: string, actor: string, now: number): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const { changes } = tx
        .query(
          `UPDATE webhooks SET state='active', attempts=0, next_at=0, failing_since=NULL
                 WHERE id=?1 AND deleted_at IS NULL`,
        )
        .run(id);
      if (changes > 0) audit(tx, actor, "resume_webhook", id, "", now);
      return changes > 0;
    }),
  );
}
