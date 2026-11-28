/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Transactions as rusqlite's `transaction_with_behavior`: committed when `f`
// returns, rolled back when it throws.

import type { Database } from "bun:sqlite";

export type Behavior = "DEFERRED" | "IMMEDIATE" | "EXCLUSIVE";

/** Run `f` in a transaction begun with `behavior`. */
export function transaction<T>(db: Database, behavior: Behavior, f: (db: Database) => T): T {
  db.run(`BEGIN ${behavior}`);
  try {
    const out = f(db);
    db.run("COMMIT");
    return out;
  } catch (e) {
    if (db.inTransaction) db.run("ROLLBACK");
    throw e;
  }
}

/** Run `f` in an IMMEDIATE transaction: it holds the write lock from BEGIN. */
export function immediate<T>(db: Database, f: (db: Database) => T): T {
  return transaction(db, "IMMEDIATE", f);
}
