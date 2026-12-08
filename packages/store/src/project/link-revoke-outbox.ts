/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The notices of revoked links still to be told to the peer: one entry per
// link, written in the transaction that revokes it and tried again until the
// peer acknowledged it (or the link is no longer known there).

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import type { ProjectDb } from "./index.ts";
import { COLS, type Link, type LinkRow, row } from "./links.ts";
import { retryWait } from "./proposal-sends.ts";

/** How long a notice that was started is left before it is tried again, ms. */
export const REVOKE_IN_FLIGHT_MS = 5000;

/** Queue the notice for revoked link `link`, due now (inside the caller's transaction). */
export function enqueueRevokeTx(c: Database, link: string, now: number): void {
  c.query(
    "INSERT OR IGNORE INTO link_revoke_outbox(link_id,next_at,created_at) VALUES(?1,?2,?2)",
  ).run(link, now);
}

/** The revoked links whose notice is due by `now`, with their rows. */
export function revokeDue(db: ProjectDb, now: number, limit = 16): Link[] {
  return read(db, (c) =>
    c
      .query<LinkRow, [number, number]>(
        `SELECT ${COLS} FROM links WHERE id IN (
           SELECT link_id FROM link_revoke_outbox WHERE sent_at IS NULL AND next_at<=?1
            ORDER BY next_at LIMIT ?2)`,
      )
      .all(now, Math.max(limit, 1))
      .map(row),
  );
}

/** Save that the notice may reach the peer; false when it is not due or already told. */
export function revokeStart(db: ProjectDb, link: string, now: number): boolean {
  return write(
    db,
    (c) =>
      c
        .query(
          `UPDATE link_revoke_outbox SET next_at=?2+?3
            WHERE link_id=?1 AND next_at<=?2 AND sent_at IS NULL`,
        )
        .run(link, now, REVOKE_IN_FLIGHT_MS).changes !== 0,
  );
}

/** The peer has the notice (or has no such link): it is not sent again. */
export function revokeSent(db: ProjectDb, link: string, now: number): void {
  write(db, (c) => {
    c.query(
      "UPDATE link_revoke_outbox SET sent_at=?2, last_error=NULL WHERE link_id=?1 AND sent_at IS NULL",
    ).run(link, now);
  });
}

/** A failed attempt (`error`; the peer asked to wait `askedMs`): tried again later. */
export function revokeFailed(
  db: ProjectDb,
  link: string,
  error: string,
  askedMs: number | null,
  now: number,
): void {
  write(db, (c) => {
    const e = c
      .query<{ attempts: number }, [string]>(
        "SELECT attempts FROM link_revoke_outbox WHERE link_id=?1",
      )
      .get(link);
    if (e === null) return;
    c.query(
      `UPDATE link_revoke_outbox SET attempts=attempts+1, last_error=?2, next_at=?3
        WHERE link_id=?1 AND sent_at IS NULL`,
    ).run(link, error, now + retryWait(e.attempts, askedMs));
  });
}

/** Whether the notice of `link` is still waiting to be told. */
export function revokePending(db: ProjectDb, link: string): boolean {
  return read(
    db,
    (c) =>
      c.query("SELECT 1 FROM link_revoke_outbox WHERE link_id=?1 AND sent_at IS NULL").get(link) !==
      null,
  );
}
