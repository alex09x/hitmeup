/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Handle to `server.db`: one writer plus pooled readers (hitmeup-store
// server/mod.rs).

import type { Database } from "bun:sqlite";
import { isFresh, open, Readers } from "../conn.ts";
import { wrap } from "../error.ts";
import * as migrate from "../migrate.ts";
import { SERVER } from "../schema/index.ts";
import { Template } from "../template.ts";
import { ulid } from "../ulid.ts";

const TEMPLATE = new Template("server");

/** The `server.db` store. */
export class ServerDb {
  readonly path: string;
  private readonly writer: Database;
  private readonly readers: Readers;

  private constructor(path: string, writer: Database) {
    this.path = path;
    this.writer = writer;
    this.readers = new Readers(path);
  }

  /** Open (creating if needed) and migrate `server.db` at `path`. */
  static open(path: string): ServerDb {
    TEMPLATE.seed(path, SERVER, isFresh(path), (c, p) => migrate.run(c, p, SERVER), open);
    const c = open(path);
    try {
      wrap(() => {
        migrate.run(c, path, SERVER);
        initMeta(c);
      });
    } catch (e) {
      c.close();
      throw e;
    }
    return new ServerDb(path, c);
  }

  /** Stable server id (ULID generated at creation). */
  serverId(): string {
    return this.read(
      (c) =>
        c.query<{ value: string }, []>("SELECT value FROM meta WHERE key='server_id'").get()
          ?.value ?? "",
    );
  }

  /** Current schema version. */
  schemaVersion(): number {
    return this.read(migrate.currentVersion);
  }

  /** Run `f` on the single writer connection. */
  write<T>(f: (db: Database) => T): T {
    return wrap(() => f(this.writer));
  }

  /**
   * Run `f` on a pooled read connection. It is `query_only`, so a write
   * through it fails instead of bypassing the writer and its transactions.
   */
  read<T>(f: (db: Database) => T): T {
    return this.readers.with(f);
  }

  /** Run `f` with a read-only connection (diagnostics and tests). */
  withReader<T>(f: (db: Database) => T): T {
    return this.read(f);
  }

  /** Close every connection: the last close checkpoints the WAL. */
  close(): void {
    this.readers.close();
    this.writer.close();
  }
}

function initMeta(c: Database): void {
  const has = c.query("SELECT value FROM meta WHERE key='server_id'").get();
  if (has === null) {
    c.query(
      "INSERT OR IGNORE INTO meta(key,value) VALUES('server_id', ?1), ('created_at', ?2)",
    ).run(ulid(), String(Date.now()));
  }
}
