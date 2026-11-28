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
import { currentVersion } from "./migrate.ts";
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
export interface Readers {
  readonly path: string;
  readonly idle: Database[];
}

/** Readers of `path`, opened on demand. */
export function readers(path: string): Readers {
  return { path, idle: [] };
}

/**
 * Run `f` on a query-only connection of `r`: a write through it fails
 * instead of bypassing the writer and its transactions.
 */
export function withReader<T>(r: Readers, f: (db: Database) => T): T {
  let db = r.idle.pop();
  if (db === undefined) {
    db = open(r.path);
    wrap(() => db?.run("PRAGMA query_only=1;"));
  }
  try {
    return wrap(() => f(db));
  } finally {
    if (!db.inTransaction && r.idle.length < IDLE_READERS) r.idle.push(db);
    else db.close();
  }
}

/** Close every idle connection of `r`. */
export function closeReaders(r: Readers): void {
  for (const db of r.idle.splice(0)) db.close();
}

/** A database file: its one writer and its pooled readers. */
export interface Store {
  readonly path: string;
  readonly writer: Database;
  readonly readers: Readers;
}

/** The store of `path` over the opened `writer`. */
export function store(path: string, writer: Database): Store {
  return { path, writer, readers: readers(path) };
}

/** Run `f` on the single writer connection of `s`. */
export function write<T>(s: Store, f: (db: Database) => T): T {
  return wrap(() => f(s.writer));
}

/**
 * Run `f` on a pooled read connection of `s`. It is `query_only`, so a write
 * through it fails instead of bypassing the writer and its transactions.
 */
export function read<T>(s: Store, f: (db: Database) => T): T {
  return withReader(s.readers, f);
}

/** Current schema version of `s`. */
export function schemaVersion(s: Store): number {
  return read(s, currentVersion);
}

/** Close every connection of `s`: the last close checkpoints the WAL. */
export function close(s: Store): void {
  closeReaders(s.readers);
  s.writer.close();
}

/** Open `path` and run `f` on the new connection; closed if `f` throws. */
export function opened<T>(path: string, f: (db: Database) => T): T {
  const db = open(path);
  try {
    return wrap(() => f(db));
  } catch (e) {
    db.close();
    throw e;
  }
}
