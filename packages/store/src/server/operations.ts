/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Idempotency records of server.db (hitmeup-store server/operations.rs).

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { lookup, type Once, record } from "../ops.ts";
import { immediate } from "../tx.ts";
import type { ServerDb } from "./index.ts";

/** A stored idempotent operation. */
export interface Operation {
  /** Account id, agent id, or `anon:<ip-hash>`. */
  principal: string;
  /** Endpoint identifier. */
  endpoint: string;
  /** Client idempotency key. */
  key: string;
  /** Digest of the request. */
  request_digest: Uint8Array;
  /** HTTP status. */
  status: number;
  /** Response body; never contains a secret. */
  response: string;
  /** Expiry, unix ms. */
  expires_at: number;
}

/** A non-expired operation. */
export function getOperation(
  db: ServerDb,
  principal: string,
  endpoint: string,
  key: string,
  now: number,
): Operation | null {
  const row = read(db, (c) =>
    c
      .query<Omit<Operation, "principal" | "endpoint" | "key">, [string, string, string, number]>(
        `SELECT request_digest, status, response, expires_at FROM operations
                 WHERE principal=?1 AND endpoint=?2 AND key=?3 AND expires_at>?4`,
      )
      .get(principal, endpoint, key, now),
  );
  return row === null ? null : { principal, endpoint, key, ...row };
}

/**
 * Store an operation. An expired record under the same key is replaced; a
 * live one is kept. Whether this call stored the record.
 */
export function putOperation(db: ServerDb, o: Operation, now: number): boolean {
  return write(
    db,
    (c) =>
      c
        .query(
          `INSERT INTO operations(principal, endpoint, key, request_digest, status, response, expires_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7)
                 ON CONFLICT(principal, endpoint, key) DO UPDATE SET
                   request_digest=excluded.request_digest, status=excluded.status,
                   response=excluded.response, expires_at=excluded.expires_at
                 WHERE operations.expires_at<=?8`,
        )
        .run(
          o.principal,
          o.endpoint,
          o.key,
          o.request_digest,
          o.status,
          o.response,
          o.expires_at,
          now,
        ).changes === 1,
  );
}

/** Who asks, where, with which key and request. */
export interface OnceKey {
  principal: string;
  endpoint: string;
  key: string;
  digest: Uint8Array;
}

/**
 * Run a mutation at most once per `(principal, endpoint, key)`. In ONE
 * immediate transaction: a live record with the same digest is replayed
 * without calling `f`; a live record with another digest fails with
 * `idempotency_key_reused`; otherwise `f` runs and its value, status and
 * response are recorded together with its writes. If `f` throws, its writes
 * and the record are rolled back.
 */
export function runOnce<T>(
  db: ServerDb,
  k: OnceKey,
  now: number,
  ttlMs: number,
  f: (tx: Database) => { value: T; status: number; response: string },
): Once<T> {
  return write(db, (c) =>
    immediate(c, (tx): Once<T> => {
      const op = { ...k, status: 0, response: "", expires_at: now + ttlMs };
      const replayed = lookup(tx, op, now);
      if (replayed !== null) return { replayed };
      const { value, status, response } = f(tx);
      record(tx, { ...op, status, response });
      return { done: value };
    }),
  );
}

/** Delete expired records; how many. */
export function purgeExpiredOperations(db: ServerDb, now: number): number {
  return write(db, (c) => c.query("DELETE FROM operations WHERE expires_at<=?1").run(now).changes);
}
