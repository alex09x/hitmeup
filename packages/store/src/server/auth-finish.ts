/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Atomic finish steps of the browser sign-in ceremonies (hitmeup-store
// server/auth_finish.rs). The server first reads ("peeks") a ceremony's
// state to verify the WebAuthn response, then calls one of these functions,
// which consume the ceremony and make every resulting write in ONE
// transaction. A concurrent second finish, or any failure, leaves nothing
// half done.

import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { Hash } from "../index.ts";
import { immediate } from "../tx.ts";
import { type BrowserSession, insertBrowserSessionTx } from "./browser-sessions.ts";
import { type CeremonyKey, consumeTx } from "./ceremonies.ts";
import { type Device, insertDeviceTx } from "./devices.ts";
import type { ServerDb } from "./index.ts";
import { insertPasskeyTx, type Passkey } from "./passkeys.ts";

/** State of a live, unconsumed ceremony matching `key`, without consuming it. */
export function peekCeremony(db: ServerDb, key: CeremonyKey, now: number): string {
  const row = read(db, (c) =>
    c
      .query<
        { state: string },
        [string, string, Hash, number, Hash | null, string | null, string | null]
      >(
        `SELECT state FROM webauthn_ceremonies
                 WHERE id=?1 AND purpose=?2 AND browser_nonce_hash=?3
                   AND consumed_at IS NULL AND expires_at>?4
                   AND setup_token_hash IS ?5 AND invite_ref IS ?6 AND account_id IS ?7`,
      )
      .get(
        key.id,
        key.purpose,
        key.nonce_hash,
        now,
        key.setup_token_hash,
        key.invite_ref,
        key.account_id,
      ),
  );
  if (row === null) throw new StoreError({ kind: "ceremony_rejected" });
  return row.state;
}

/** Whether a setup token is known, unexpired and unused. */
export function setupTokenUsable(db: ServerDb, hash: Hash, now: number): boolean {
  return read(
    db,
    (c) =>
      c
        .query(
          "SELECT 1 FROM setup_tokens WHERE token_hash=?1 AND used_at IS NULL AND expires_at>?2",
        )
        .get(hash, now) !== null,
  );
}

/**
 * Finish a login: consume the ceremony, store the passkey's updated
 * credential, and create the browser device and its session.
 */
export function finishLogin(
  db: ServerDb,
  key: CeremonyKey,
  now: number,
  passkey: { id: string; credential: string },
  device: Device,
  session: BrowserSession,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      consumeTx(tx, key, now);
      const { changes } = tx
        .query("UPDATE passkeys SET credential=?3, last_used_at=?4 WHERE id=?1 AND account_id=?2")
        .run(passkey.id, session.account_id, passkey.credential, now);
      if (changes !== 1) throw new StoreError({ kind: "not_found" });
      insertDeviceTx(tx, device);
      insertBrowserSessionTx(tx, session);
    }),
  );
}

/**
 * Start recovery: burn one unused recovery code of the account and create a
 * browser device with a recovery-scope session. `not_found` when the code is
 * unknown or already used.
 */
export function startRecovery(
  db: ServerDb,
  codeHash: Hash,
  now: number,
  device: Device,
  session: BrowserSession,
): void {
  if (session.scope !== "recovery") {
    throw new StoreError({ kind: "invalid", message: "recovery needs a recovery-scope session" });
  }
  write(db, (c) =>
    immediate(c, (tx) => {
      const { changes } = tx
        .query(
          `UPDATE recovery_codes SET used_at=?3
                 WHERE account_id=?1 AND code_hash=?2 AND used_at IS NULL`,
        )
        .run(session.account_id, codeHash, now);
      if (changes !== 1) throw new StoreError({ kind: "not_found" });
      insertDeviceTx(tx, device);
      insertBrowserSessionTx(tx, session);
    }),
  );
}

/**
 * Finish adding a passkey: consume the ceremony bound to the session's
 * account, insert the passkey, and rotate the browser session: the old one
 * (often recovery scope) is deleted and `newSession` (full scope, same
 * device) replaces it.
 */
export function finishAddPasskey(
  db: ServerDb,
  key: CeremonyKey,
  now: number,
  passkey: Passkey,
  oldSessionHash: Hash,
  newSession: BrowserSession,
): void {
  if (
    key.account_id !== passkey.account_id ||
    newSession.account_id !== passkey.account_id ||
    newSession.scope !== "full"
  ) {
    throw new StoreError({ kind: "ceremony_rejected" });
  }
  write(db, (c) =>
    immediate(c, (tx) => {
      consumeTx(tx, key, now);
      insertPasskeyTx(tx, passkey);
      const { changes } = tx
        .query(
          `DELETE FROM browser_sessions
                 WHERE session_hash=?1 AND account_id=?2 AND device_id=?3 AND expires_at>?4`,
        )
        .run(oldSessionHash, passkey.account_id, newSession.device_id, now);
      if (changes !== 1) throw new StoreError({ kind: "not_found" });
      insertBrowserSessionTx(tx, newSession);
    }),
  );
}
