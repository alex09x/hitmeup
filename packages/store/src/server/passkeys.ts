/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Passkeys: serialized WebAuthn credentials (hitmeup-store
// server/passkeys.rs).

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ServerDb } from "./index.ts";

/** A passkey row. */
export interface Passkey {
  /** ULID. */
  id: string;
  /** Owning account. */
  account_id: string;
  /** WebAuthn credential id. */
  credential_id: Uint8Array;
  /** Serialized credential JSON. */
  credential: string;
  /** User-facing name. */
  name: string;
  /** Creation time, unix ms. */
  created_at: number;
  /** Last use, unix ms. */
  last_used_at: number | null;
}

const COLS = "id, account_id, credential_id, credential, name, created_at, last_used_at";

export function insertPasskeyTx(c: Database, p: Passkey): void {
  c.query(`INSERT INTO passkeys(${COLS}) VALUES (?1,?2,?3,?4,?5,?6,?7)`).run(
    p.id,
    p.account_id,
    p.credential_id,
    p.credential,
    p.name,
    p.created_at,
    p.last_used_at,
  );
}

const count = (c: Database, sql: string, ...args: string[]) =>
  c.query<{ n: number }, string[]>(sql).get(...args)?.n ?? 0;

/** Insert a passkey. */
export function insertPasskey(db: ServerDb, p: Passkey): void {
  write(db, (c) => insertPasskeyTx(c, p));
}

/** An account's passkeys, oldest first. */
export function listPasskeys(db: ServerDb, accountId: string): Passkey[] {
  return read(db, (c) =>
    c
      .query<Passkey, [string]>(
        `SELECT ${COLS} FROM passkeys WHERE account_id=?1 ORDER BY created_at, id`,
      )
      .all(accountId),
  );
}

/** A passkey by WebAuthn credential id. */
export function passkeyByCredentialId(db: ServerDb, credId: Uint8Array): Passkey | null {
  return read(db, (c) =>
    c
      .query<Passkey, [Uint8Array]>(`SELECT ${COLS} FROM passkeys WHERE credential_id=?1`)
      .get(credId),
  );
}

/** Store the updated credential JSON (counter) and last-use time. */
export function updatePasskeyAfterUse(
  db: ServerDb,
  id: string,
  credential: string,
  lastUsedAt: number,
): void {
  write(db, (c) => {
    const { changes } = c
      .query("UPDATE passkeys SET credential=?2, last_used_at=?3 WHERE id=?1")
      .run(id, credential, lastUsedAt);
    if (changes === 0) throw new StoreError({ kind: "not_found" });
  });
}

/**
 * Delete a passkey. Refuses the account's last passkey when it has no unused
 * recovery codes. Whether a row was deleted.
 */
export function deletePasskey(db: ServerDb, accountId: string, id: string): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const total = count(tx, "SELECT COUNT(*) AS n FROM passkeys WHERE account_id=?1", accountId);
      const owned = count(
        tx,
        "SELECT COUNT(*) AS n FROM passkeys WHERE account_id=?1 AND id=?2",
        accountId,
        id,
      );
      if (owned === 0) return false;
      const unused = count(
        tx,
        "SELECT COUNT(*) AS n FROM recovery_codes WHERE account_id=?1 AND used_at IS NULL",
        accountId,
      );
      if (total === 1 && unused === 0) throw new StoreError({ kind: "last_passkey" });
      tx.query("DELETE FROM passkeys WHERE id=?1 AND account_id=?2").run(id, accountId);
      return true;
    }),
  );
}
