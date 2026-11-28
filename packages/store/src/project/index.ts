/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One project's database (hitmeup-store project/mod.rs).

import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { isFresh, open, Readers } from "../conn.ts";
import { StoreError, wrap } from "../error.ts";
import * as migrate from "../migrate.ts";
import { PROJECT } from "../schema/index.ts";
import { Template } from "../template.ts";
import { immediate } from "../tx.ts";
import { BlobBytes } from "./blob_bytes.ts";
import { normalizeTx } from "./links.ts";
import { backfillIntentsTx } from "./proposals.ts";
import { repair } from "./replica.ts";
import { adoptInterimV1 } from "./upgrade.ts";

/** A time source, unix ms. */
export type Clock = () => number;

const TEMPLATE = new Template("project");

function migrated(c: Database, p: string): void {
  adoptInterimV1(c);
  migrate.run(c, p, PROJECT);
}

/** One project's database. */
export class ProjectDb {
  readonly path: string;
  /** The project this database belongs to. */
  readonly projectId: string;
  private readonly writer: Database;
  private readonly readers: Readers;
  /** blobs.db, opened on first use. */
  private blobs: BlobBytes | undefined;
  /** The time source for what is visible now; the wall clock unless set. */
  private clock: Clock | undefined;

  private constructor(path: string, projectId: string, writer: Database) {
    this.path = path;
    this.projectId = projectId;
    this.writer = writer;
    this.readers = new Readers(path);
  }

  /**
   * Create (or open, if it exists) the database of project `projectId` at
   * `path`. Refuses a file that belongs to another project.
   */
  static create(path: string, projectId: string): ProjectDb {
    mkdirSync(dirname(path), { recursive: true });
    TEMPLATE.seed(path, PROJECT, isFresh(path), migrated, open);
    const c = open(path);
    return ProjectDb.guard(c, () => {
      migrated(c, path);
      c.query("INSERT OR IGNORE INTO meta(key, value) VALUES('project_id', ?1)").run(projectId);
      return ProjectDb.finish(path, c, projectId);
    });
  }

  /** Open and migrate an existing project database. */
  static open(path: string): ProjectDb {
    return ProjectDb.openInner(path, null);
  }

  /**
   * Open an existing project database that must belong to `projectId`; a
   * misplaced or restored file of another project is refused (`invalid`)
   * before anything is served from it.
   */
  static openExpecting(path: string, projectId: string): ProjectDb {
    return ProjectDb.openInner(path, projectId);
  }

  private static openInner(path: string, expect: string | null): ProjectDb {
    if (!existsSync(path) || !statSync(path).isFile()) throw new StoreError({ kind: "not_found" });
    const c = open(path);
    return ProjectDb.guard(c, () => {
      migrated(c, path);
      return ProjectDb.finish(path, c, expect);
    });
  }

  /** Run `f` on the new writer `c`; closed again if `f` throws. */
  private static guard(c: Database, f: () => ProjectDb): ProjectDb {
    try {
      return wrap(f);
    } catch (e) {
      c.close();
      throw e;
    }
  }

  private static finish(path: string, c: Database, expect: string | null): ProjectDb {
    const id = c
      .query<{ value: string }, []>("SELECT value FROM meta WHERE key='project_id'")
      .get()?.value;
    if (id === undefined) {
      throw new StoreError({ kind: "invalid", message: "project.db without project_id" });
    }
    if (expect !== null && expect !== id) {
      throw new StoreError({
        kind: "invalid",
        message: `${path} belongs to project ${id}, not ${expect}`,
      });
    }
    // Links whose alias can't address them get one; then links from before
    // replicas existed get theirs (this project's file, checked above).
    immediate(c, (tx) => {
      normalizeTx(tx, []);
      // Proposals from before intents were kept get theirs from the request
      // they still hold.
      backfillIntentsTx(tx);
    });
    repair(c);
    return new ProjectDb(path, id, c);
  }

  /** Use `clock` for "now" (set once, by the server, before serving). */
  setClock(clock: Clock): void {
    this.clock ??= clock;
  }

  /** Now, by this database's clock (unix ms). */
  now(): number {
    return this.clock ? this.clock() : Date.now();
  }

  /** Current schema version. */
  schemaVersion(): number {
    return this.read(migrate.currentVersion);
  }

  /**
   * How many rows this database's single writer changed so far. A change
   * means cached grant information may need a fresh read.
   */
  writerChanges(): number {
    return this.writer.query<{ n: number }, []>("SELECT total_changes() AS n").get()?.n ?? 0;
  }

  /** Run `f` on the single writer connection. */
  write<T>(f: (db: Database) => T): T {
    return wrap(() => f(this.writer));
  }

  /** Run `f` on a pooled query-only connection. */
  read<T>(f: (db: Database) => T): T {
    return this.readers.with(f);
  }

  /** Run `f` with a read-only connection (diagnostics and tests). */
  withReader<T>(f: (db: Database) => T): T {
    return this.read(f);
  }

  /** The project's attachment bytes (`blobs.db` next to `project.db`). */
  bytes(): BlobBytes {
    this.blobs ??= BlobBytes.open(join(dirname(this.path), "blobs.db"));
    return this.blobs;
  }

  /** A project setting from `meta` (e.g. `display_name`). */
  setting(key: string): string | null {
    return this.read(
      (c) =>
        c.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key=?1").get(key)
          ?.value ?? null,
    );
  }

  /**
   * Set a project setting in `meta`. `schema_version` and `project_id` are
   * not settings and are refused.
   */
  setSetting(key: string, value: string): void {
    notASetting(key);
    this.write((c) =>
      c
        .query(
          `INSERT INTO meta(key, value) VALUES(?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
        )
        .run(key, value),
    );
  }

  /**
   * The setting `key`, set to `init()` first if it has none: the first value
   * written wins, a later caller gets that one (never replaced).
   */
  settingOrInit(key: string, init: () => string): string {
    const had = this.setting(key);
    if (had !== null) return had;
    notASetting(key);
    return this.write((c) => {
      c.query("INSERT OR IGNORE INTO meta(key, value) VALUES(?1, ?2)").run(key, init());
      return c.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key=?1").get(key)
        ?.value as string;
    });
  }

  /** Close every connection: the last close checkpoints the WAL. */
  close(): void {
    this.blobs?.close();
    this.readers.close();
    this.writer.close();
  }
}

function notASetting(key: string): void {
  if (key === "schema_version" || key === "project_id") {
    throw new StoreError({ kind: "invalid", message: `${key} is not a setting` });
  }
}
