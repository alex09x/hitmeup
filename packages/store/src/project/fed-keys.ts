/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The project's federation keys (hitmeup-store project/fed_keys.rs): ed25519
// bytes the server makes and uses. One current key; rotation keeps the
// previous one valid for an overlap, then it retires.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";

export interface FedKey {
  key_id: string;
  /** 32 bytes. */
  public: Uint8Array;
  /** The 32-byte seed. */
  secret: Uint8Array;
  created_at: number;
  retire_at: number | null;
}

const COLS = "key_id, public, secret, created_at, retire_at";
const CURRENT = `SELECT ${COLS} FROM fed_keys WHERE retire_at IS NULL ORDER BY created_at DESC, key_id DESC LIMIT 1`;

function row(r: FedKey | null): FedKey | null {
  if (r === null) return null;
  if (r.public.length !== 32 || r.secret.length !== 32)
    throw new Error("a fed key that is not 32 bytes");
  return { ...r, public: new Uint8Array(r.public), secret: new Uint8Array(r.secret) };
}

const current = (c: Database) => row(c.query<FedKey, []>(CURRENT).get());

/** The current key (the newest without a retire time). */
export function fedKeyCurrent(db: ProjectDb): FedKey | null {
  return read(db, current);
}

/** Keys valid at `now`: the current one and any in their overlap, newest first. */
export function fedKeysValid(db: ProjectDb, now: number): FedKey[] {
  return read(db, (c) =>
    c
      .query<FedKey, [number]>(
        `SELECT ${COLS} FROM fed_keys WHERE retire_at IS NULL OR retire_at > ?1 ORDER BY created_at DESC`,
      )
      .all(now)
      .flatMap((k) => row(k) ?? []),
  );
}

/**
 * Make `k` the current key. The previous current key stays valid until
 * `now + overlapMs`. With `onlyIfNone`, nothing changes when a key exists
 * (first use); the current key after the call.
 */
export function fedKeyInstall(
  db: ProjectDb,
  k: FedKey,
  now: number,
  overlapMs: number,
  onlyIfNone: boolean,
): FedKey {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const cur = current(tx);
      if (onlyIfNone && cur !== null) return cur;
      tx.query("UPDATE fed_keys SET retire_at=?1 WHERE retire_at IS NULL").run(now + overlapMs);
      tx.query(`INSERT INTO fed_keys(${COLS}) VALUES (?1,?2,?3,?4,NULL)`).run(
        k.key_id,
        k.public,
        k.secret,
        now,
      );
      return { ...k, created_at: now, retire_at: null };
    }),
  );
}
