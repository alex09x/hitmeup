/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The global layer of the work settings (no Rust counterpart): the server's
// defaults for every project, in `server.db`. A key without a row, or with a
// value that is no longer valid, has its built-in default. Who may write is
// the server's owner: the account that set the server up (the first one).

import type { Database } from "bun:sqlite";
import { settings } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ServerDb } from "./index.ts";

/** The values stored in a `settings` table that are valid for their key. */
export function storedTx(c: Database): Partial<settings.Settings> {
  const out: Record<string, unknown> = {};
  for (const r of c
    .query<{ key: string; value: string }, []>("SELECT key, value FROM settings")
    .all()) {
    if (!settings.isKey(r.key)) continue;
    let v: unknown;
    try {
      v = JSON.parse(r.value);
    } catch {
      continue;
    }
    const ok = settings.check(r.key, v);
    if (ok.ok) out[r.key] = ok.value;
  }
  return out as Partial<settings.Settings>;
}

/** `key` as a setting's name; an `invalid` store error when there is none. */
export function knownKey(key: string): settings.Key {
  if (!settings.isKey(key)) {
    throw new StoreError({ kind: "invalid", message: `No setting is named \`${key}\`.` });
  }
  return key;
}

/** The value `v` of `key`, checked; an `invalid` store error says why not. */
export function checked(key: string, v: unknown): settings.Settings[settings.Key] {
  const r = settings.check(knownKey(key), v);
  if (!r.ok) throw new StoreError({ kind: "invalid", message: r.why });
  return r.value;
}

/** Record `account` as the server's owner, once: a recorded owner is kept. */
export function recordServerOwnerTx(c: Database, account: string): void {
  c.query("INSERT OR IGNORE INTO meta(key, value) VALUES('server_owner', ?1)").run(account);
}

/**
 * The server's owner: the account recorded by the setup (meta server_owner).
 * A database with no record (made without the setup) has the first account
 * inserted. Neither depends on the accounts' clock times.
 */
function serverOwnerTx(c: Database): string | null {
  const rec = c
    .query<{ value: string }, []>("SELECT value FROM meta WHERE key='server_owner'")
    .get();
  if (rec !== null) return rec.value;
  return (
    c.query<{ id: string }, []>("SELECT id FROM accounts ORDER BY rowid LIMIT 1").get()?.id ?? null
  );
}

/** Whether `account` is the server's owner, while it is not disabled. */
export function isServerOwnerTx(c: Database, account: string): boolean {
  if (serverOwnerTx(c) !== account) return false;
  const row = c
    .query<{ disabled_at: number | null }, [string]>("SELECT disabled_at FROM accounts WHERE id=?1")
    .get(account);
  return row !== null && row.disabled_at === null;
}

/** Whether `account` may change the global defaults. */
export function isServerOwner(db: ServerDb, account: string): boolean {
  return read(db, (c) => isServerOwnerTx(c, account));
}

/** The global defaults: each one set on this server, or the built-in. */
export function globalSettings(db: ServerDb): settings.Settings {
  return { ...settings.defaults(), ...read(db, storedTx) };
}

/** The rows of the global defaults, in the order of the settings. */
export function globalRows(db: ServerDb): settings.GlobalRow[] {
  const set = read(db, storedTx);
  const builtin = settings.defaults();
  return settings.KEYS.map((key) => ({
    key,
    value: set[key] ?? builtin[key],
    default: builtin[key],
    set: set[key] !== undefined,
  }));
}

/** Give the global default `key` the value `v` (checked) in one transaction with the owner's right. */
export function setGlobalSetting(
  db: ServerDb,
  key: string,
  v: unknown,
  by: string,
  now: number,
): void {
  const value = checked(key, v);
  write(db, (c) =>
    immediate(c, (tx) => {
      if (!isServerOwnerTx(tx, by)) throw new StoreError({ kind: "forbidden" });
      tx.query(
        `INSERT INTO settings(key, value, updated_at, updated_by) VALUES (?1,?2,?3,?4)
           ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at,
             updated_by=excluded.updated_by`,
      ).run(key, JSON.stringify(value), now, by);
    }),
  );
}

/** Return the global default `key` to its built-in value. */
export function resetGlobalSetting(db: ServerDb, key: string, by: string): void {
  knownKey(key);
  write(db, (c) =>
    immediate(c, (tx) => {
      if (!isServerOwnerTx(tx, by)) throw new StoreError({ kind: "forbidden" });
      tx.query("DELETE FROM settings WHERE key=?1").run(key);
    }),
  );
}
