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
import { close, opened, read, type Store, store, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import * as migrate from "../migrate.ts";
import { PROJECT } from "../schema/index.ts";
import { seed } from "../template.ts";
import { immediate } from "../tx.ts";
import { type BlobBytes, openBlobs } from "./blob_bytes.ts";
import { normalizeTx } from "./links.ts";
import { backfillIntentsTx } from "./proposals.ts";
import { repair } from "./replica.ts";
import { adoptInterimV1 } from "./upgrade.ts";

/** A time source, unix ms. */
export type Clock = () => number;

/** One project's database. */
export type ProjectDb = Store & {
  readonly kind: "project";
  /** The project this database belongs to. */
  readonly projectId: string;
  /** blobs.db, opened on first use. */
  blobs?: BlobBytes;
  /** The time source for what is visible now; the wall clock unless set. */
  clock?: Clock;
};

function migrated(c: Database, p: string): void {
  adoptInterimV1(c);
  migrate.run(c, p, PROJECT);
}

/**
 * Create (or open, if it exists) the database of project `projectId` at
 * `path`. Refuses a file that belongs to another project.
 */
export function createProject(path: string, projectId: string): ProjectDb {
  mkdirSync(dirname(path), { recursive: true });
  seed("project", path, PROJECT, migrated);
  return opened(path, (c) => {
    migrated(c, path);
    c.query("INSERT OR IGNORE INTO meta(key, value) VALUES('project_id', ?1)").run(projectId);
    return finish(path, c, projectId);
  });
}

/**
 * Open and migrate an existing project database. With `expect`, it must
 * belong to that project: a misplaced or restored file of another project
 * is refused (`invalid`) before anything is served from it.
 */
export function openProject(path: string, expect: string | null = null): ProjectDb {
  if (!existsSync(path) || !statSync(path).isFile()) throw new StoreError({ kind: "not_found" });
  return opened(path, (c) => {
    migrated(c, path);
    return finish(path, c, expect);
  });
}

function finish(path: string, c: Database, expect: string | null): ProjectDb {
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
  return { ...store(path, c), kind: "project", projectId: id };
}

/** Use `clock` for "now" (set once, by the server, before serving). */
export function setClock(db: ProjectDb, clock: Clock): void {
  db.clock ??= clock;
}

/** Now, by the database's clock (unix ms). */
export function now(db: ProjectDb): number {
  return db.clock ? db.clock() : Date.now();
}

/**
 * How many rows the database's single writer changed so far. A change means
 * cached grant information may need a fresh read.
 */
export function writerChanges(db: ProjectDb): number {
  return db.writer.query<{ n: number }, []>("SELECT total_changes() AS n").get()?.n ?? 0;
}

/** The project's attachment bytes (`blobs.db` next to `project.db`). */
export function bytes(db: ProjectDb): BlobBytes {
  db.blobs ??= openBlobs(join(dirname(db.path), "blobs.db"));
  return db.blobs;
}

/** A project setting from `meta` (e.g. `display_name`). */
export function setting(db: ProjectDb, key: string): string | null {
  return read(
    db,
    (c) =>
      c.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key=?1").get(key)?.value ??
      null,
  );
}

/**
 * Set a project setting in `meta`. `schema_version` and `project_id` are not
 * settings and are refused.
 */
export function setSetting(db: ProjectDb, key: string, value: string): void {
  notASetting(key);
  write(db, (c) =>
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
export function settingOrInit(db: ProjectDb, key: string, init: () => string): string {
  const had = setting(db, key);
  if (had !== null) return had;
  notASetting(key);
  return write(db, (c) => {
    c.query("INSERT OR IGNORE INTO meta(key, value) VALUES(?1, ?2)").run(key, init());
    return c.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key=?1").get(key)
      ?.value as string;
  });
}

/** Close the project's connections, and its blobs.db if it was opened. */
export function closeProject(db: ProjectDb): void {
  if (db.blobs) close(db.blobs);
  close(db);
}

function notASetting(key: string): void {
  if (key === "schema_version" || key === "project_id") {
    throw new StoreError({ kind: "invalid", message: `${key} is not a setting` });
  }
}
