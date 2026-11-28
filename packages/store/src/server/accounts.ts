/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Accounts (hitmeup-store server/accounts.rs).

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { ServerDb } from "./index.ts";

/** An account row. */
export interface Account {
  /** ULID. */
  id: string;
  /** Unique (case-insensitive) username. */
  username: string;
  display_name: string;
  /** Creation time, unix ms. */
  created_at: number;
  /** Disable time, unix ms. */
  disabled_at: number | null;
}

export const COLS = "id, username, display_name, created_at, disabled_at";

export function insertAccount(c: Database, a: Account): void {
  c.query(
    "INSERT INTO accounts(id, username, display_name, created_at, disabled_at) VALUES (?1,?2,?3,?4,?5)",
  ).run(a.id, a.username, a.display_name, a.created_at, a.disabled_at);
}

/** Create an account. */
export function createAccount(db: ServerDb, a: Account): void {
  write(db, (c) => insertAccount(c, a));
}

/** An account by id. */
export function accountById(db: ServerDb, id: string): Account | null {
  return read(db, (c) =>
    c.query<Account, [string]>(`SELECT ${COLS} FROM accounts WHERE id=?1`).get(id),
  );
}

/** An account by username (case-insensitive). */
export function accountByUsername(db: ServerDb, username: string): Account | null {
  return read(db, (c) =>
    c.query<Account, [string]>(`SELECT ${COLS} FROM accounts WHERE username=?1`).get(username),
  );
}

/** Number of accounts. */
export function countAccounts(db: ServerDb): number {
  return read(
    db,
    (c) => c.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM accounts").get()?.n ?? 0,
  );
}

/** Disable an account; its tokens and browser sessions stop resolving. */
export function disableAccount(db: ServerDb, id: string, now: number): void {
  write(db, (c) => {
    const { changes } = c
      .query("UPDATE accounts SET disabled_at=?2 WHERE id=?1 AND disabled_at IS NULL")
      .run(id, now);
    if (changes !== 1) throw new StoreError({ kind: "not_found" });
  });
}
