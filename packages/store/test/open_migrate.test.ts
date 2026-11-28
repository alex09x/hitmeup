/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Connection setup, migrations and constraints (hitmeup-store
// tests/open_migrate.rs and conn.rs tests).

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { open, Readers } from "../src/conn.ts";
import { isKind, StoreError } from "../src/error.ts";
import { backupPath, currentVersion, run } from "../src/migrate.ts";
import { SERVER } from "../src/schema/index.ts";
import { ServerDb } from "../src/server/index.ts";
import { tempDir } from "./support.ts";

const latest = () => SERVER[SERVER.length - 1]?.[0] ?? 0;

function account(db: Database, id: string, username: string): void {
  db.query(
    "INSERT INTO accounts(id, username, display_name, created_at) VALUES (?1, ?2, ?2, 1)",
  ).run(id, username);
}

describe("open and migrate", () => {
  test("a fresh create sets the pragmas", () => {
    const d = tempDir();
    const db = ServerDb.open(join(d, "server.db"));
    const p = db.withReader((c) => ({
      fk: c.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys,
      jm: c.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode,
      sync: c.query<{ synchronous: number }, []>("PRAGMA synchronous").get()?.synchronous,
      av: c.query<{ auto_vacuum: number }, []>("PRAGMA auto_vacuum").get()?.auto_vacuum,
      bt: c.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout,
    }));
    expect(p).toEqual({ fk: 1, jm: "wal", sync: 2, av: 2, bt: 5000 });
    expect(db.schemaVersion()).toBe(latest());
    expect(db.serverId()).toHaveLength(26);
    db.close();
  });

  test("a reopen keeps the data and migrates nothing", () => {
    const d = tempDir();
    const p = join(d, "server.db");
    const first = ServerDb.open(p);
    first.write((c) => account(c, "A1", "alice"));
    const id = first.serverId();
    first.close();
    const db = ServerDb.open(p);
    expect(db.serverId()).toBe(id);
    expect(db.schemaVersion()).toBe(latest());
    const found = db.read((c) =>
      c.query<{ id: string }, [string]>("SELECT id FROM accounts WHERE username=?1").get("ALICE"),
    );
    expect(found?.id).toBe("A1");
    expect(existsSync(backupPath(p, latest()))).toBe(false);
    const c = open(p);
    run(c, p, SERVER);
    expect(currentVersion(c)).toBe(latest());
    c.close();
    db.close();
  });

  test("a failing migration rolls back, with a backup", () => {
    const d = tempDir();
    const p = join(d, "server.db");
    const db = ServerDb.open(p);
    db.write((c) => account(c, "A1", "alice"));
    db.close();
    const c = open(p);
    const next = latest() + 1;
    const list = [...SERVER, [next, "CREATE TABLE extra (x INTEGER); THIS IS NOT SQL;"] as const];
    let err: unknown;
    try {
      run(c, p, list);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StoreError);
    expect((err as StoreError).detail).toMatchObject({ kind: "migration", version: next });
    expect(currentVersion(c)).toBe(latest());
    const extra = c
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='extra'")
      .get();
    expect(extra?.n).toBe(0);
    c.close();
    const bak = backupPath(p, next);
    expect(existsSync(bak)).toBe(true);
    const b = new Database(bak, { readonly: true });
    expect(b.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM accounts").get()?.n).toBe(1);
    b.close();
  });

  test("a schema newer than this build is refused", () => {
    const d = tempDir();
    const p = join(d, "server.db");
    ServerDb.open(p).close();
    const c = open(p);
    c.query("UPDATE meta SET value=?1 WHERE key='schema_version'").run(String(latest() + 1));
    c.close();
    expect(() => ServerDb.open(p)).toThrow(
      `database schema v${latest() + 1} is newer than supported v${latest()}`,
    );
  });

  test("foreign keys and NOCASE uniqueness are enforced", () => {
    const d = tempDir();
    const db = ServerDb.open(join(d, "server.db"));
    db.write((c) => {
      expect(() =>
        c
          .query(
            "INSERT INTO devices(id, account_id, name, client, kind, created_at) VALUES ('D1','missing','x','hmu','cli',1)",
          )
          .run(),
      ).toThrow();
      account(c, "A1", "alice");
      expect(() => account(c, "A2", "Alice")).toThrow();
    });
    expect(() => db.write(() => db.read((c) => account(c, "A3", "bob")))).toThrow();
    db.close();
  });
});

describe("readers", () => {
  test("pooled readers see new commits and never write", () => {
    const d = tempDir();
    const p = join(d, "x.db");
    const w = open(p);
    w.run("CREATE TABLE t(v INTEGER); INSERT INTO t VALUES (1);");
    const r = new Readers(p);
    const count = () =>
      r.with((c) => c.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM t").get()?.n);
    expect(count()).toBe(1);
    w.run("INSERT INTO t VALUES (2)");
    expect(count()).toBe(2);
    expect(r.idleCount).toBe(1);
    let refused: unknown;
    try {
      r.with((c) => c.run("INSERT INTO t VALUES (3)"));
    } catch (e) {
      refused = e;
    }
    expect(isKind(refused, "sqlite")).toBe(true);
    expect(count()).toBe(2);
    r.close();
    w.close();
  });
});
