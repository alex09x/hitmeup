/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// First-run setup tokens and the atomic setup completion; sign-up from an
// invite (hitmeup-store server/setup.rs).

import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { Hash } from "../index.ts";
import { immediate } from "../tx.ts";
import { type Account, insertAccount } from "./accounts.ts";
import { consumeTx } from "./ceremonies.ts";
import type { ServerDb } from "./index.ts";
import { insertPasskeyTx, type Passkey } from "./passkeys.ts";
import { recordServerOwnerTx } from "./settings.ts";
import { insertRecoverySet } from "./tokens.ts";

/** What a finished sign-up creates: the account, its passkey and codes. */
export interface NewAccount {
  account: Account;
  passkey: Passkey;
  recovery: readonly Hash[];
}

/** Store a setup token hash. */
export function createSetupToken(
  db: ServerDb,
  hash: Hash,
  createdAt: number,
  expiresAt: number,
): void {
  write(db, (c) =>
    c
      .query("INSERT INTO setup_tokens(token_hash, created_at, expires_at) VALUES (?1,?2,?3)")
      .run(hash, createdAt, expiresAt),
  );
}

/**
 * Consume the setup ceremony, create the first account, its passkey and
 * recovery codes, and mark the token used, in ONE transaction: any failure
 * leaves the ceremony and the token unused. `setup_already_done` if any
 * account exists (checked first), `setup_token_invalid` for an unknown,
 * expired or used token, and `ceremony_rejected` if the ceremony is not a
 * live setup ceremony bound to this token and browser.
 */
export function completeSetup(
  db: ServerDb,
  token: Hash,
  ceremony: { id: string; nonce_hash: Hash },
  now: number,
  made: NewAccount,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      const n = tx.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM accounts").get()?.n ?? 0;
      if (n > 0) throw new StoreError({ kind: "setup_already_done" });
      const tok = tx
        .query<{ expires_at: number; used_at: number | null }, [Hash]>(
          "SELECT expires_at, used_at FROM setup_tokens WHERE token_hash=?1",
        )
        .get(token);
      if (tok === null || tok.used_at !== null || tok.expires_at <= now) {
        throw new StoreError({ kind: "setup_token_invalid" });
      }
      consumeTx(
        tx,
        {
          id: ceremony.id,
          purpose: "setup",
          nonce_hash: ceremony.nonce_hash,
          setup_token_hash: token,
          invite_ref: null,
          account_id: null,
        },
        now,
      );
      create(tx, made);
      recordServerOwnerTx(tx, made.account.id);
      tx.query("UPDATE setup_tokens SET used_at=?2 WHERE token_hash=?1").run(token, now);
    }),
  );
}

/**
 * Sign-up from an invite: consume the invite ceremony (bound to `inviteRef`
 * and this browser), create the account, its first passkey and recovery
 * codes, in ONE transaction. `name_taken` if the username is taken (any
 * case); `ceremony_rejected` for a ceremony that isn't live for this invite
 * and browser. Joining the project is the caller's next step.
 */
export function completeInviteSignup(
  db: ServerDb,
  inviteRef: string,
  ceremony: { id: string; nonce_hash: Hash },
  now: number,
  made: NewAccount,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      const taken =
        tx
          .query<{ n: number }, [string]>(
            "SELECT COUNT(*) AS n FROM accounts WHERE username=?1 COLLATE NOCASE",
          )
          .get(made.account.username)?.n ?? 0;
      if (taken > 0) throw new StoreError({ kind: "name_taken" });
      consumeTx(
        tx,
        {
          id: ceremony.id,
          purpose: "invite",
          nonce_hash: ceremony.nonce_hash,
          setup_token_hash: null,
          invite_ref: inviteRef,
          account_id: null,
        },
        now,
      );
      create(tx, made);
    }),
  );
}

function create(tx: Parameters<typeof insertAccount>[0], made: NewAccount): void {
  insertAccount(tx, made.account);
  insertPasskeyTx(tx, made.passkey);
  insertRecoverySet(tx, made.account.id, made.recovery);
}
