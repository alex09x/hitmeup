/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Versioned migration runner with pre-migration backups (hitmeup-store
// migrate.rs).

import type { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { StoreError } from "./error.ts";
import { rebuild } from "./rebuild.ts";

/** One ordered migration: target version and its SQL. */
export type Migration = readonly [version: number, sql: string];

/**
 * The first line of a migration that REBUILDS a table (`-- hmu:rebuild
 * <table>`): SQLite can't change a CHECK in place, so the table is copied
 * into a new one (the 12-step procedure). See rebuild.ts.
 */
export const REBUILD = "-- hmu:rebuild ";

/** Read `schema_version` from `meta`; 0 when the table or key is missing. */
export function currentVersion(db: Database): number {
  const hasMeta = db
    .query<{ e: number }, []>(
      "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta') AS e",
    )
    .get();
  if (!hasMeta?.e) return 0;
  const row = db
    .query<{ value: string }, []>("SELECT value FROM meta WHERE key='schema_version'")
    .get();
  if (row === null) return 0;
  // As Rust's i64 parse: an optional sign and digits only.
  if (!/^[+-]?\d+$/.test(row.value)) {
    throw new StoreError({
      kind: "invalid",
      message: `schema_version ${JSON.stringify(row.value)}`,
    });
  }
  return Number(row.value);
}

/** Record `version` as the schema version (inside the caller's transaction). */
export function setVersion(db: Database, version: number): void {
  db.query(
    `INSERT INTO meta(key, value) VALUES('schema_version', ?1)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
  ).run(String(version));
}

/** Path of the backup written before migrating to `version`. */
export function backupPath(db: string, version: number): string {
  return `${db}.pre-v${version}.bak`;
}

/** A consistent copy of the database (in place of SQLite's backup API). */
function writeBackup(db: Database, path: string, version: number): void {
  const to = backupPath(path, version);
  // As the backup API, a later backup of the same version replaces it.
  rmSync(to, { force: true });
  db.query("VACUUM INTO ?1").run(to);
}

/** The error of a failed migration step, as the Rust store gives it. */
function failed(version: number, e: unknown): StoreError {
  const message = e instanceof Error ? e.message : String(e);
  return new StoreError({ kind: "migration", version, message }, { cause: e });
}

/**
 * Apply pending migrations. If the database already has data, a consistent
 * backup `<file>.pre-v<N>.bak` (N = highest target version) is written
 * first. Each migration runs in its own transaction; a failure rolls it back
 * and leaves the previous version intact.
 */
export function run(db: Database, path: string, migrations: readonly Migration[]): void {
  const current = currentVersion(db);
  const latest = migrations.reduce((m, [v]) => Math.max(m, v), 0);
  if (current > latest) {
    throw new StoreError({ kind: "schema_too_new", found: current, supported: latest });
  }
  const pending = migrations.filter(([v]) => v > current);
  if (pending.length === 0) return;
  if (current > 0) writeBackup(db, path, latest);
  for (const [version, sql] of pending) {
    if (sql.startsWith(REBUILD)) {
      const table = sql.slice(REBUILD.length).split("\n")[0]?.trim() ?? "";
      rebuild(db, version, table, sql);
      continue;
    }
    db.run("BEGIN");
    try {
      db.run(sql);
      setVersion(db, version);
      db.run("COMMIT");
    } catch (e) {
      if (db.inTransaction) db.run("ROLLBACK");
      throw failed(version, e);
    }
  }
}
