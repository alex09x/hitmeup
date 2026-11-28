/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// For test processes only (hitmeup-store template.rs): a new database starts
// as a copy of an empty one that is migrated already, instead of running
// every migration again. A server never turns it on. The same switch turns
// fsync off, since a test database is thrown away (conn.ts).

import type { Database } from "bun:sqlite";
import { copyFileSync, existsSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isFresh, open } from "./conn.ts";
import { StoreError } from "./error.ts";
import type { Migration } from "./migrate.ts";

let on = false;

/** From now on, new databases of this process are copies of migrated ones. */
export function copiesForTests(): void {
  on = true;
}

/** Whether this is a test process that turned copies on. */
export function copiesOn(): boolean {
  return on;
}

/** The template of each schema name, made once per process. */
const made = new Map<string, { file: string } | { error: string }>();

/**
 * When copies are on and `path` has no database yet, put a copy of the
 * migrated empty database `name` at `path`; `build` makes it the first time.
 */
export function seed(
  name: string,
  path: string,
  migrations: readonly Migration[],
  build: (db: Database, path: string) => void,
): void {
  if (!on || !isFresh(path)) return;
  let t = made.get(name);
  if (t === undefined) {
    try {
      t = { file: make(name, migrations, build) };
    } catch (e) {
      t = { error: e instanceof Error ? e.message : String(e) };
    }
    made.set(name, t);
  }
  if ("error" in t) {
    throw new StoreError({ kind: "invalid", message: `database template: ${t.error}` });
  }
  copyFileSync(t.file, path);
}

/**
 * The template file: named by the schema, so a changed migration makes a new
 * one; made under another name and renamed, so two test processes never see
 * half a file.
 */
function make(
  name: string,
  migrations: readonly Migration[],
  build: (db: Database, path: string) => void,
): string {
  const digest = Bun.hash(JSON.stringify(migrations)).toString(16).padStart(16, "0");
  const file = join(tmpdir(), `hitmeup-ts-${name}-${digest}.db`);
  if (existsSync(file)) return file;
  const part = join(tmpdir(), `hitmeup-ts-${name}-${process.pid}.part.db`);
  for (const end of ["", "-wal", "-shm"]) rmSync(`${part}${end}`, { force: true });
  const db = open(part);
  try {
    build(db, part);
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  renameSync(part, file);
  return file;
}
