/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Idempotency records used inside the SAME transaction as the mutation they
// guard: server.db for projects, project.db for project objects
// (hitmeup-store ops.rs).

import type { Database } from "bun:sqlite";
import { StoreError } from "./error.ts";

/**
 * An `Idempotency-Key` operation: who, which endpoint, the key, a digest of
 * the request, and the reply to store.
 */
export interface OpRecord {
  /** Account or principal id. */
  principal: string;
  /** Endpoint name, e.g. `POST /v1/projects`. */
  endpoint: string;
  /** Client key. */
  key: string;
  /** SHA-256 of the canonical request. */
  digest: Uint8Array;
  /** Reply status to store. */
  status: number;
  /** Reply body to store (never a secret). */
  response: string;
  /** Expiry, unix ms. */
  expires_at: number;
}

/** A reply stored earlier for the same request. */
export interface Replay {
  status: number;
  response: string;
}

/** What a guarded mutation did: ran now, or the earlier run's reply. */
export type Once<T> = { done: T } | { replayed: Replay };

/** Whether two byte strings are equal. */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * The stored reply of a live record with the same digest; null when there is
 * no live record; `idempotency_key_reused` when the key was used with
 * another request.
 */
export function lookup(c: Database, op: OpRecord, now: number): Replay | null {
  const row = c
    .query<
      { request_digest: Uint8Array; status: number; response: string },
      [string, string, string, number]
    >(
      `SELECT request_digest, status, response FROM operations
             WHERE principal=?1 AND endpoint=?2 AND key=?3 AND expires_at>?4`,
    )
    .get(op.principal, op.endpoint, op.key, now);
  if (row === null) return null;
  if (!sameBytes(row.request_digest, op.digest)) {
    throw new StoreError({ kind: "idempotency_key_reused" });
  }
  return { status: row.status, response: row.response };
}

/** Store the record (replacing an expired one with the same key). */
export function record(c: Database, op: OpRecord): void {
  c.query(
    `INSERT INTO operations(principal, endpoint, key, request_digest, status, response, expires_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7)
         ON CONFLICT(principal, endpoint, key) DO UPDATE SET
           request_digest=excluded.request_digest, status=excluded.status,
           response=excluded.response, expires_at=excluded.expires_at`,
  ).run(op.principal, op.endpoint, op.key, op.digest, op.status, op.response, op.expires_at);
}
