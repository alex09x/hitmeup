/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Short-lived WebAuthn ceremony state with atomic single use
// (hitmeup-store server/ceremonies.rs).

import type { Database } from "bun:sqlite";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { Hash } from "../index.ts";
import type { ServerDb } from "./index.ts";

/** What a ceremony is for. */
export type Purpose = "setup" | "login" | "add_passkey" | "invite";

/** A ceremony row to insert. */
export interface Ceremony {
  /** ULID. */
  id: string;
  purpose: Purpose;
  /** Hash of the nonce binding the ceremony to one browser. */
  browser_nonce_hash: Hash;
  /** Setup token hash (purpose = setup). */
  setup_token_hash: Hash | null;
  /** Invite reference (purpose = invite). */
  invite_ref: string | null;
  /** Account (purpose = add_passkey). */
  account_id: string | null;
  /** Serialized WebAuthn state. */
  state: string;
  /** Expiry, unix ms. */
  expires_at: number;
}

/**
 * What a finish request must prove to consume a ceremony: its id, purpose,
 * the browser nonce, and exactly the binding the ceremony was made with.
 */
export interface CeremonyKey {
  id: string;
  purpose: Purpose;
  /** Hash of the browser nonce. */
  nonce_hash: Hash;
  /** Expected setup token hash (null unless purpose = setup). */
  setup_token_hash: Hash | null;
  /** Expected invite reference (null unless purpose = invite). */
  invite_ref: string | null;
  /** Expected account (null unless purpose = add_passkey). */
  account_id: string | null;
}

/** Insert a ceremony. */
export function insertCeremony(db: ServerDb, c: Ceremony): void {
  write(db, (conn) =>
    conn
      .query(
        `INSERT INTO webauthn_ceremonies(id, purpose, browser_nonce_hash, setup_token_hash,
                   invite_ref, account_id, state, expires_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)`,
      )
      .run(
        c.id,
        c.purpose,
        c.browser_nonce_hash,
        c.setup_token_hash,
        c.invite_ref,
        c.account_id,
        c.state,
        c.expires_at,
      ),
  );
}

/**
 * Atomically consume a ceremony once; its state. Rejects a wrong purpose,
 * wrong nonce, wrong binding, expired or already consumed ceremony.
 */
export function consumeCeremony(db: ServerDb, key: CeremonyKey, now: number): string {
  return write(db, (c) => consumeTx(c, key, now));
}

/**
 * Consume inside the caller's transaction, so a later failure rolls the
 * consumption back too. `IS` compares NULLs as equal, so an absent binding
 * must also be absent on the row.
 */
export function consumeTx(c: Database, k: CeremonyKey, now: number): string {
  const row = c
    .query<
      { state: string },
      [string, string, Hash, number, Hash | null, string | null, string | null]
    >(
      `UPDATE webauthn_ceremonies SET consumed_at=?4
         WHERE id=?1 AND purpose=?2 AND browser_nonce_hash=?3
           AND consumed_at IS NULL AND expires_at>?4
           AND setup_token_hash IS ?5 AND invite_ref IS ?6 AND account_id IS ?7
         RETURNING state`,
    )
    .get(k.id, k.purpose, k.nonce_hash, now, k.setup_token_hash, k.invite_ref, k.account_id);
  if (row === null) throw new StoreError({ kind: "ceremony_rejected" });
  return row.state;
}
