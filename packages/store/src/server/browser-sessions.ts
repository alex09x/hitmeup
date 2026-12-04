/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Browser sessions, stored as hashes (hitmeup-store
// server/browser_sessions.rs).

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { Hash } from "../index.ts";
import type { ServerDb } from "./index.ts";

/** A normal session, or one that may only recover the account. */
export type Scope = "full" | "recovery";

/** A browser session row. */
export interface BrowserSession {
  /** SHA-256 of the session secret. */
  session_hash: Hash;
  /** Owning account. */
  account_id: string;
  /** Browser device. */
  device_id: string;
  scope: Scope;
  /** SHA-256 of the CSRF secret. */
  csrf_hash: Hash;
  /** Creation time, unix ms. */
  created_at: number;
  /** Expiry, unix ms. */
  expires_at: number;
}

function scopeOf(s: string): Scope {
  if (s === "full" || s === "recovery") return s;
  throw new StoreError({ kind: "invalid", message: `scope ${JSON.stringify(s)}` });
}

function hashOf(v: Uint8Array): Hash {
  if (v.length !== 32) throw new StoreError({ kind: "invalid", message: "hash length" });
  return v;
}

/**
 * Insert a session. Fails with `device_unavailable` unless the device is live
 * and belongs to the session's enabled account.
 */
export function insertBrowserSession(db: ServerDb, s: BrowserSession): void {
  write(db, (c) => insertBrowserSessionTx(c, s));
}

/** Insert inside the caller's transaction, with the same checks. */
export function insertBrowserSessionTx(c: Database, s: BrowserSession): void {
  const { changes } = c
    .query(
      `INSERT INTO browser_sessions(session_hash, account_id, device_id, scope, csrf_hash, created_at, expires_at)
         SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE EXISTS (
           SELECT 1 FROM devices d JOIN accounts a ON a.id = d.account_id
           WHERE d.id=?3 AND d.account_id=?2 AND d.revoked_at IS NULL AND a.disabled_at IS NULL)`,
    )
    .run(
      s.session_hash,
      s.account_id,
      s.device_id,
      s.scope,
      s.csrf_hash,
      s.created_at,
      s.expires_at,
    );
  if (changes !== 1) throw new StoreError({ kind: "device_unavailable" });
}

/**
 * Resolve a non-expired session whose device is live, belongs to the
 * session's account, and whose account is enabled.
 */
export function resolveBrowserSession(
  db: ServerDb,
  hash: Hash,
  now: number,
): BrowserSession | null {
  const row = read(db, (c) =>
    c
      .query<Omit<BrowserSession, "session_hash" | "scope"> & { scope: string }, [Hash, number]>(
        `SELECT s.account_id AS account_id, s.device_id AS device_id, s.scope AS scope,
                   s.csrf_hash AS csrf_hash, s.created_at AS created_at, s.expires_at AS expires_at
                 FROM browser_sessions s
                 JOIN devices d ON d.id = s.device_id AND d.account_id = s.account_id
                 JOIN accounts a ON a.id = s.account_id
                 WHERE s.session_hash=?1 AND s.expires_at>?2
                   AND d.revoked_at IS NULL AND a.disabled_at IS NULL`,
      )
      .get(hash, now),
  );
  if (row === null) return null;
  return {
    ...row,
    session_hash: hash,
    scope: scopeOf(row.scope),
    csrf_hash: hashOf(row.csrf_hash),
  };
}

/**
 * Move the end of a full session that is live at `now` to `until`; true if
 * it moved. The end never moves back, and a recovery session keeps its end.
 */
export function extendBrowserSession(
  db: ServerDb,
  hash: Hash,
  now: number,
  until: number,
): boolean {
  return write(
    db,
    (c) =>
      c
        .query(
          `UPDATE browser_sessions SET expires_at=?3
             WHERE session_hash=?1 AND scope='full' AND expires_at>?2 AND expires_at<?3`,
        )
        .run(hash, now, until).changes === 1,
  );
}

/** Change a session's scope. */
export function setBrowserSessionScope(db: ServerDb, hash: Hash, scope: Scope): void {
  write(db, (c) => {
    const { changes } = c
      .query("UPDATE browser_sessions SET scope=?2 WHERE session_hash=?1")
      .run(hash, scope);
    if (changes === 0) throw new StoreError({ kind: "not_found" });
  });
}

/** Delete a session; true if it existed. */
export function deleteBrowserSession(db: ServerDb, hash: Hash): boolean {
  return write(
    db,
    (c) => c.query("DELETE FROM browser_sessions WHERE session_hash=?1").run(hash).changes === 1,
  );
}
