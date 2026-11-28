/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Rebuild migrations (hitmeup-store tests/rebuild.rs): run with foreign keys
// off, checked by ids, child rows and key values, rolled back on any
// difference, and foreign keys are back on afterwards on every path.

import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { open } from "../src/conn.ts";
import * as migrate from "../src/migrate.ts";
import { tempDir } from "./support.ts";

const V1 = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE p (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('a')));
CREATE TABLE c (id INTEGER PRIMARY KEY, pid TEXT NOT NULL REFERENCES p(id));
CREATE TABLE d (id INTEGER PRIMARY KEY, owner TEXT REFERENCES p(id));
CREATE TABLE e (id TEXT PRIMARY KEY, pid TEXT NOT NULL REFERENCES p(id));
CREATE TABLE f (pid TEXT NOT NULL REFERENCES p(id), tag TEXT NOT NULL, PRIMARY KEY (pid, tag));
INSERT INTO p VALUES ('p1','a'), ('p2','a');
INSERT INTO c(pid) VALUES ('p1'), ('p2'), ('p1');
INSERT INTO d(owner) VALUES ('p2'), (NULL);
INSERT INTO e VALUES ('e1','p1'), ('e2','p2');
INSERT INTO f VALUES ('p1','x'), ('p2','y');
`;

/** The widened table, then `tail` (more SQL inside the same migration). */
const rebuild = (copy: string, tail: string) => `${migrate.REBUILD}p
CREATE TABLE p_new (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('a','b')));
${copy}
DROP TABLE p;
ALTER TABLE p_new RENAME TO p;
${tail}`;

const COPY = "INSERT INTO p_new SELECT id, kind FROM p;";

function opened(): [Database, string] {
  const path = join(tempDir(), "t.db");
  const c = open(path);
  migrate.run(c, path, [[1, V1]]);
  return [c, path];
}

const fkOn = (c: Database) =>
  c.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys === 1;

const rows = (c: Database) =>
  c
    .query<{ r: string }, []>(
      `SELECT 'p:'||id||kind AS r FROM p UNION ALL SELECT 'c:'||id||pid FROM c UNION ALL SELECT 'd:'||id||ifnull(owner,'-') FROM d
       UNION ALL SELECT 'e:'||id||pid FROM e UNION ALL SELECT 'f:'||pid||tag FROM f ORDER BY 1`,
    )
    .all()
    .map((x) => x.r);

const fails = (f: () => unknown) => {
  try {
    f();
  } catch {
    return true;
  }
  return false;
};

test("a checked rebuild widens the table and keeps every row", () => {
  const [c, path] = opened();
  const before = rows(c);
  migrate.run(c, path, [
    [1, V1],
    [2, rebuild(COPY, "")],
  ]);
  expect(migrate.currentVersion(c)).toBe(2);
  expect(fkOn(c)).toBe(true);
  expect(rows(c)).toEqual(before);
  c.run("INSERT INTO p VALUES ('p3','b')");
  // Foreign keys are enforced again.
  expect(fails(() => c.run("INSERT INTO c(pid) VALUES ('nobody')"))).toBe(true);
  c.close();
});

test("any difference or failure rolls back with foreign keys on", () => {
  const cases = [
    // A failure after the copy.
    rebuild(COPY, "INSERT INTO no_such_table VALUES (1);"),
    // Ids changed in the copy.
    rebuild("INSERT INTO p_new SELECT id||'x', kind FROM p;", ""),
    // A parent lost in the copy (its children would dangle).
    rebuild("INSERT INTO p_new SELECT id, kind FROM p WHERE id <> 'p2';", ""),
    // A child key value changed.
    rebuild(COPY, "UPDATE c SET pid='p2' WHERE pid='p1';"),
    // A child row added.
    rebuild(COPY, "INSERT INTO d(owner) VALUES ('p1');"),
    // A TEXT-keyed child's id changed (its rowid and key value stay).
    rebuild(COPY, "UPDATE e SET id='e9' WHERE id='e1';"),
    // A composite-keyed child's key changed.
    rebuild(COPY, "UPDATE f SET tag='z' WHERE pid='p1';"),
  ];
  for (const sql of cases) {
    const [c, path] = opened();
    const before = rows(c);
    expect([
      fails(() =>
        migrate.run(c, path, [
          [1, V1],
          [2, sql],
        ]),
      ),
      fkOn(c),
      migrate.currentVersion(c),
      rows(c),
      // The old CHECK still holds.
      fails(() => c.run("INSERT INTO p VALUES ('p9','b')")),
    ]).toEqual([true, true, 1, before, true]);
    // Reopened, the file is the same.
    c.close();
    const again = open(path);
    expect([migrate.currentVersion(again), rows(again)]).toEqual([1, before]);
    again.close();
  }
});
