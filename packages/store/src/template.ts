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

/** A migrated empty database, made once per process and schema. */
export class Template {
  private readonly name: string;
  private made: { file: string } | { error: string } | undefined;

  constructor(name: string) {
    this.name = name;
  }

  /**
   * When copies are on and `path` has no database yet, put a copy of the
   * template at `path`; `build` makes the template the first time.
   */
  seed(
    path: string,
    migrations: readonly Migration[],
    fresh: boolean,
    build: (db: Database, path: string) => void,
    open: (path: string) => Database,
  ): void {
    if (!on || !fresh) return;
    if (this.made === undefined) {
      try {
        this.made = { file: this.make(migrations, build, open) };
      } catch (e) {
        this.made = { error: e instanceof Error ? e.message : String(e) };
      }
    }
    if ("error" in this.made) {
      throw new StoreError({ kind: "invalid", message: `database template: ${this.made.error}` });
    }
    copyFileSync(this.made.file, path);
  }

  /**
   * The template file: named by the schema, so a changed migration makes a
   * new one; made under another name and renamed, so two test processes
   * never see half a file.
   */
  private make(
    migrations: readonly Migration[],
    build: (db: Database, path: string) => void,
    open: (path: string) => Database,
  ): string {
    const digest = Bun.hash(JSON.stringify(migrations)).toString(16).padStart(16, "0");
    const file = join(tmpdir(), `hitmeup-ts-${this.name}-${digest}.db`);
    if (existsSync(file)) return file;
    const part = join(tmpdir(), `hitmeup-ts-${this.name}-${process.pid}.part.db`);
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
}
