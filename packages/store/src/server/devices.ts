/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Devices of accounts (hitmeup-store server/devices.rs).

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ServerDb } from "./index.ts";

/** A device row. */
export interface Device {
  /** ULID. */
  id: string;
  /** Owning account. */
  account_id: string;
  name: string;
  /** Client software string. */
  client: string;
  kind: "cli" | "desktop" | "browser";
  /** Creation time, unix ms. */
  created_at: number;
  /** Last seen, unix ms. */
  last_seen_at: number | null;
  /** Revocation time, unix ms. */
  revoked_at: number | null;
}

const COLS = "id, account_id, name, client, kind, created_at, last_seen_at, revoked_at";

export function insertDeviceTx(c: Database, d: Device): void {
  c.query(`INSERT INTO devices(${COLS}) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)`).run(
    d.id,
    d.account_id,
    d.name,
    d.client,
    d.kind,
    d.created_at,
    d.last_seen_at,
    d.revoked_at,
  );
}

/** Create a device. */
export function createDevice(db: ServerDb, d: Device): void {
  write(db, (c) => insertDeviceTx(c, d));
}

/** An account's devices, oldest first. */
export function listDevices(db: ServerDb, accountId: string): Device[] {
  return read(db, (c) =>
    c
      .query<Device, [string]>(
        `SELECT ${COLS} FROM devices WHERE account_id=?1 ORDER BY created_at, id`,
      )
      .all(accountId),
  );
}

/** Record activity. */
export function touchDevice(db: ServerDb, id: string, lastSeenAt: number): void {
  write(db, (c) => {
    const { changes } = c
      .query("UPDATE devices SET last_seen_at=?2 WHERE id=?1")
      .run(id, lastSeenAt);
    if (changes === 0) throw new StoreError({ kind: "not_found" });
  });
}

/** Cut what a revoked device still holds: its tokens and browser sessions. */
function cut(tx: Database, id: string, now: number): void {
  tx.query("UPDATE account_tokens SET revoked_at=?2 WHERE device_id=?1 AND revoked_at IS NULL").run(
    id,
    now,
  );
  tx.query("DELETE FROM browser_sessions WHERE device_id=?1").run(id);
}

/** Revoke a device, its tokens, and delete its browser sessions atomically. */
export function revokeDevice(db: ServerDb, id: string, now: number): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      const { changes } = tx
        .query("UPDATE devices SET revoked_at=?2 WHERE id=?1 AND revoked_at IS NULL")
        .run(id, now);
      if (changes === 0) {
        const exists = tx.query("SELECT 1 FROM devices WHERE id=?1").get(id);
        if (exists === null) throw new StoreError({ kind: "not_found" });
      }
      cut(tx, id, now);
    }),
  );
}

/**
 * Revoke devices created before `olderThan` that were never seen. How many
 * were revoked.
 */
export function autoRevokeUnusedDevices(db: ServerDb, olderThan: number, now: number): number {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const ids = tx
        .query<{ id: string }, [number]>(
          "SELECT id FROM devices WHERE last_seen_at IS NULL AND revoked_at IS NULL AND created_at < ?1",
        )
        .all(olderThan)
        .map((r) => r.id);
      for (const id of ids) {
        tx.query("UPDATE devices SET revoked_at=?2 WHERE id=?1").run(id, now);
        cut(tx, id, now);
      }
      return ids.length;
    }),
  );
}
