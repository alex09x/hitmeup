/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Connection setup shared by every database (hitmeup-store conn.rs).

import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { wrap } from "./error.ts";
import { copiesOn } from "./template.ts";

export type { Database };

const COMMON_PRAGMAS = `PRAGMA foreign_keys=ON;
PRAGMA journal_mode=WAL;
PRAGMA synchronous=FULL;
PRAGMA busy_timeout=5000;`;

/**
 * Apply the required pragmas. When `fresh`, `auto_vacuum=INCREMENTAL` is
 * set first, before anything creates a table or switches the journal mode.
 */
export function configure(db: Database, fresh: boolean): void {
  wrap(() => {
    if (fresh) db.run("PRAGMA auto_vacuum=INCREMENTAL;");
    db.run(COMMON_PRAGMAS);
    // A test process's databases are thrown away: no fsync per commit.
    if (copiesOn()) db.run("PRAGMA synchronous=OFF;");
  });
}

/** True when the file does not exist yet or is empty. */
export function isFresh(path: string): boolean {
  try {
    return statSync(path).size === 0;
  } catch {
    return true;
  }
}

/** Open a configured connection to `path`, creating it if needed. */
export function open(path: string): Database {
  const fresh = isFresh(path);
  const db = wrap(() => new Database(path, { create: true, strict: true }));
  try {
    configure(db, fresh);
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}

/** Idle readers kept per database file. */
const IDLE_READERS = 16;

/**
 * Query-only connections to one file, reused. Each statement outside a
 * transaction reads the latest committed state (WAL), so reuse never serves
 * stale data; a connection left inside a transaction is closed.
 */
export class Readers {
  readonly path: string;
  private readonly idle: Database[] = [];

  constructor(path: string) {
    this.path = path;
  }

  /**
   * Run `f` on a query-only connection: a write through it fails instead of
   * bypassing the writer and its transactions.
   */
  with<T>(f: (db: Database) => T): T {
    let db = this.idle.pop();
    if (db === undefined) {
      db = open(this.path);
      wrap(() => db?.run("PRAGMA query_only=1;"));
    }
    try {
      return wrap(() => f(db));
    } finally {
      if (!db.inTransaction && this.idle.length < IDLE_READERS) this.idle.push(db);
      else db.close();
    }
  }

  /** How many connections wait for reuse (tests). */
  get idleCount(): number {
    return this.idle.length;
  }

  /** Close every idle connection. */
  close(): void {
    for (const db of this.idle.splice(0)) db.close();
  }
}
