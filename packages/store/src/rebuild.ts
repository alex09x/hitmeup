/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A table rebuild migration (SQLite's 12-step procedure), checked
// (hitmeup-store rebuild.rs):
//
// 1. `PRAGMA foreign_keys=OFF`, OUTSIDE the transaction (it is a no-op
//    inside one);
// 2. BEGIN; snapshot the table's ids and, for EVERY table whose foreign key
//    points at it, each child row's declared primary key (or rowid when it
//    has none) with its key value;
// 3. the migration's SQL (create the new table, copy, drop, rename,
//    recreate indexes and triggers);
// 4. the same ids, the same child rows and key values, and
//    `foreign_key_check` empty, or it is rolled back;
// 5. the version; COMMIT;
// 6. `PRAGMA foreign_keys=ON` on EVERY path (success or error), checked.

import type { Database } from "bun:sqlite";
import { StoreError } from "./error.ts";
import { setVersion } from "./migrate.ts";

/** Run rebuild migration `version` of `table` with `sql`. */
export function rebuild(db: Database, version: number, table: string, sql: string): void {
  db.run("PRAGMA foreign_keys=OFF");
  let failure: unknown;
  try {
    checked(db, version, table, sql);
  } catch (e) {
    failure = e;
  }
  // Back on, whatever happened, and verified.
  let off: unknown;
  try {
    db.run("PRAGMA foreign_keys=ON");
    const fk = db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get();
    if (fk?.foreign_keys !== 1) {
      off = new StoreError({
        kind: "invalid",
        message: "foreign keys could not be turned back on",
      });
    }
  } catch (e) {
    off = e;
  }
  if (failure !== undefined) throw StoreError.from(failure);
  if (off !== undefined) throw StoreError.from(off);
}

/** What failed a check, as a migration error. */
function broken(version: number, why: string): StoreError {
  return new StoreError({
    kind: "invalid",
    message: `migration to v${version}: ${why}; rolled back`,
  });
}

function count(db: Database, sql: string): number {
  return db.query<{ n: number }, []>(sql).get()?.n ?? 0;
}

function checked(db: Database, version: number, table: string, sql: string): void {
  db.run("BEGIN");
  try {
    step(db, version, table, sql);
    db.run("COMMIT");
  } catch (e) {
    if (db.inTransaction) db.run("ROLLBACK");
    throw e;
  }
}

function step(db: Database, version: number, table: string, sql: string): void {
  const children = db
    .query<{ name: string; from: string }, [string]>(
      `SELECT m.name AS name, f."from" AS "from" FROM sqlite_master m, pragma_foreign_key_list(m.name) f
             WHERE m.type='table' AND f."table"=?1 AND m.name<>?1 ORDER BY m.name, f."from"`,
    )
    .all(table);
  // A table's rows by its declared primary key (all columns).
  const keyOf = (t: string): string => {
    const pk = db
      .query<{ name: string }, [string]>(
        "SELECT name FROM pragma_table_info(?1) WHERE pk > 0 ORDER BY pk",
      )
      .all(t)
      .map((r) => r.name);
    return pk.length === 0 ? "rowid" : pk.map((k) => `"${k}"`).join(", ");
  };
  const parentKey = keyOf(table);
  db.run(`DROP TABLE IF EXISTS temp.hmu_snap_parent;
         CREATE TEMP TABLE hmu_snap_parent AS SELECT ${parentKey} FROM "${table}";`);
  // Each child row by its DECLARED primary key (all columns of it), or by
  // rowid when it has none, with its key value: a changed child id is a
  // difference even when its rowid stays.
  const picks = children.map((c) => `${keyOf(c.name)}, "${c.from}"`);
  children.forEach((c, i) => {
    db.run(`DROP TABLE IF EXISTS temp.hmu_snap_${i};
             CREATE TEMP TABLE hmu_snap_${i} AS SELECT ${picks[i]} FROM "${c.name}";`);
  });
  try {
    db.run(sql);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new StoreError({ kind: "migration", version, message }, { cause: e });
  }
  // The same rows on both sides (EXCEPT both ways covers counts too, as ids
  // and row ids are unique).
  const differ = (a: string, b: string) =>
    count(
      db,
      `SELECT (SELECT count(*) FROM (${a} EXCEPT ${b})) + (SELECT count(*) FROM (${b} EXCEPT ${a})) AS n`,
    );
  const n = differ(
    "SELECT * FROM temp.hmu_snap_parent",
    `SELECT ${parentKey} FROM main."${table}"`,
  );
  if (n > 0) throw broken(version, `${n} ${table} ids differ after the copy`);
  children.forEach((c, i) => {
    const n = differ(
      `SELECT * FROM temp.hmu_snap_${i}`,
      `SELECT ${picks[i]} FROM main."${c.name}"`,
    );
    if (n > 0) throw broken(version, `${n} rows of ${c.name}.${c.from} differ`);
  });
  const dangling = count(db, "SELECT count(*) AS n FROM pragma_foreign_key_check");
  if (dangling > 0) throw broken(version, `${dangling} foreign keys dangle`);
  children.forEach((_, i) => {
    db.run(`DROP TABLE temp.hmu_snap_${i};`);
  });
  db.run("DROP TABLE temp.hmu_snap_parent;");
  setVersion(db, version);
}
