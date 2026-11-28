/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Account (device) tokens, stored as hashes (hitmeup-store
// server/tokens.rs); and recovery codes, hashes only (recovery.rs).

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import type { Hash } from "../index.ts";
import { transaction } from "../tx.ts";
import type { ServerDb } from "./index.ts";

/** Store the hash of a token issued to `deviceId`. */
export function insertAccountToken(
  db: ServerDb,
  hash: Hash,
  deviceId: string,
  createdAt: number,
): void {
  write(db, (c) =>
    c
      .query("INSERT INTO account_tokens(token_hash, device_id, created_at) VALUES (?1,?2,?3)")
      .run(hash, deviceId, createdAt),
  );
}

/**
 * Resolve a token to its account and device, only when the token and device
 * are not revoked and the account is not disabled.
 */
export function resolveAccountToken(
  db: ServerDb,
  hash: Hash,
): { account_id: string; device_id: string } | null {
  return read(db, (c) =>
    c
      .query<{ account_id: string; device_id: string }, [Hash]>(
        `SELECT d.account_id AS account_id, t.device_id AS device_id FROM account_tokens t
                 JOIN devices d ON d.id = t.device_id
                 JOIN accounts a ON a.id = d.account_id
                 WHERE t.token_hash=?1 AND t.revoked_at IS NULL
                   AND d.revoked_at IS NULL AND a.disabled_at IS NULL`,
      )
      .get(hash),
  );
}

export function insertRecoverySet(c: Database, accountId: string, hashes: readonly Hash[]): void {
  const insert = c.query("INSERT INTO recovery_codes(account_id, code_hash) VALUES (?1,?2)");
  for (const h of hashes) insert.run(accountId, h);
}

/** Replace the account's whole recovery-code set in one transaction. */
export function replaceRecoveryCodes(
  db: ServerDb,
  accountId: string,
  hashes: readonly Hash[],
): void {
  write(db, (c) =>
    transaction(c, "DEFERRED", (tx) => {
      tx.query("DELETE FROM recovery_codes WHERE account_id=?1").run(accountId);
      insertRecoverySet(tx, accountId, hashes);
    }),
  );
}

/** Burn an unused code; true only the first time. */
export function burnRecoveryCode(
  db: ServerDb,
  accountId: string,
  hash: Hash,
  now: number,
): boolean {
  return write(
    db,
    (c) =>
      c
        .query(
          "UPDATE recovery_codes SET used_at=?3 WHERE account_id=?1 AND code_hash=?2 AND used_at IS NULL",
        )
        .run(accountId, hash, now).changes === 1,
  );
}

/** Number of unused recovery codes. */
export function countUnusedRecoveryCodes(db: ServerDb, accountId: string): number {
  return read(
    db,
    (c) =>
      c
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM recovery_codes WHERE account_id=?1 AND used_at IS NULL",
        )
        .get(accountId)?.n ?? 0,
  );
}
