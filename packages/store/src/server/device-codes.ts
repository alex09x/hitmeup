/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// OAuth-style device codes: the poll state machine and one-shot consumption
// (hitmeup-store server/device_codes.rs).

import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { Hash } from "../index.ts";
import { immediate } from "../tx.ts";
import { type Device, insertDeviceTx } from "./devices.ts";
import type { ServerDb } from "./index.ts";

/** Device-code state as a polling client sees it. */
export type PollState =
  /** Waiting for a decision. */
  | "pending"
  /** Polled faster than the interval; the interval grew by 5 s. */
  | "slow_down"
  | "denied"
  | "expired"
  /** Approved and not yet consumed. */
  | "approved"
  /** Already consumed. */
  | "consumed";

/** A device code to create. */
export interface NewDeviceCode {
  /** SHA-256 of the device code. */
  device_code_hash: Hash;
  /** Short code shown to the user. */
  user_code: string;
  /** Client software string. */
  client: string;
  /** Proposed device name. */
  device_name: string;
  /** The kind of the device the login makes. */
  kind: "cli" | "desktop";
  /** Creation time, unix ms. */
  created_at: number;
  /** Expiry, unix ms. */
  expires_at: number;
  /** Minimum poll interval in seconds. */
  interval_s: number;
}

/**
 * Fields for the device issued on consumption (account, client and kind come
 * from the code). An empty name takes the name recorded with the code.
 */
export interface IssuedDevice {
  id: string;
  name: string;
}

/** Create a pending device code. */
export function createDeviceCode(db: ServerDb, d: NewDeviceCode): void {
  write(db, (c) =>
    c
      .query(
        `INSERT INTO device_codes(device_code_hash, user_code, client, device_name, created_at, expires_at, interval_s, kind)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8)`,
      )
      .run(
        d.device_code_hash,
        d.user_code,
        d.client,
        d.device_name,
        d.created_at,
        d.expires_at,
        d.interval_s,
        d.kind,
      ),
  );
}

/** Record a poll; the resulting state. */
export function recordPoll(db: ServerDb, hash: Hash, now: number): PollState {
  return pollDeviceCode(db, hash, now).state;
}

/**
 * Record a poll: the resulting state, and the polling interval in seconds in
 * force after it (clients wait that long before the next poll). Polling
 * faster than the interval yields `slow_down` and grows it by 5.
 */
export function pollDeviceCode(
  db: ServerDb,
  hash: Hash,
  now: number,
): { state: PollState; interval_s: number } {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const row = tx
        .query<
          {
            expires_at: number;
            interval_s: number;
            last_poll_at: number | null;
            decision: string | null;
            consumed_at: number | null;
          },
          [Hash]
        >(
          `SELECT expires_at, interval_s, last_poll_at, decision, consumed_at
                     FROM device_codes WHERE device_code_hash=?1`,
        )
        .get(hash);
      if (row === null) throw new StoreError({ kind: "not_found" });
      if (row.consumed_at !== null) return { state: "consumed", interval_s: row.interval_s };
      if (now >= row.expires_at) return { state: "expired", interval_s: row.interval_s };
      const tooFast = row.last_poll_at !== null && now - row.last_poll_at < row.interval_s * 1000;
      const interval = tooFast ? row.interval_s + 5 : row.interval_s;
      tx.query(
        "UPDATE device_codes SET last_poll_at=?2, interval_s=?3 WHERE device_code_hash=?1",
      ).run(hash, now, interval);
      let state: PollState = "pending";
      if (tooFast) state = "slow_down";
      else if (row.decision === "denied") state = "denied";
      else if (row.decision === "approved") state = "approved";
      return { state, interval_s: interval };
    }),
  );
}

/** Approve or deny a pending, unexpired code by its user code. */
export function decideDeviceCode(
  db: ServerDb,
  userCode: string,
  approve: boolean,
  accountId: string,
  now: number,
): void {
  write(db, (c) => {
    const { changes } = c
      .query(
        `UPDATE device_codes SET decision=?2, decided_by=?3
                 WHERE user_code=?1 AND decision IS NULL AND consumed_at IS NULL AND expires_at>?4`,
      )
      .run(userCode, approve ? "approved" : "denied", accountId, now);
    if (changes !== 1) throw new StoreError({ kind: "device_code_state" });
  });
}

/**
 * Consume an approved, unexpired, unconsumed code exactly once: creates the
 * device and its token and records `issued_device_id`, atomically.
 */
export function consumeDeviceCode(
  db: ServerDb,
  hash: Hash,
  now: number,
  dev: IssuedDevice,
  tokenHash: Hash,
): Device {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const code = tx
        .query<
          { client: string; decided_by: string; device_name: string; kind: Device["kind"] },
          [Hash, number]
        >(
          `SELECT client, decided_by, device_name, kind FROM device_codes
                     WHERE device_code_hash=?1 AND decision='approved' AND consumed_at IS NULL
                       AND expires_at>?2 AND decided_by IS NOT NULL`,
        )
        .get(hash, now);
      if (code === null) throw new StoreError({ kind: "device_code_state" });
      const device: Device = {
        id: dev.id,
        account_id: code.decided_by,
        name: dev.name === "" ? code.device_name : dev.name,
        client: code.client,
        kind: code.kind,
        created_at: now,
        last_seen_at: null,
        revoked_at: null,
      };
      insertDeviceTx(tx, device);
      tx.query(
        "INSERT INTO account_tokens(token_hash, device_id, created_at) VALUES (?1,?2,?3)",
      ).run(tokenHash, device.id, now);
      tx.query(
        "UPDATE device_codes SET consumed_at=?2, issued_device_id=?3 WHERE device_code_hash=?1",
      ).run(hash, now, device.id);
      return device;
    }),
  );
}

/**
 * `expires_at` of the code with this user code, if it exists. Lets the
 * approval page tell "expired" from "already decided".
 */
export function userCodeExpiresAt(db: ServerDb, userCode: string): number | null {
  return read(
    db,
    (c) =>
      c
        .query<{ expires_at: number }, [string]>(
          "SELECT expires_at FROM device_codes WHERE user_code=?1",
        )
        .get(userCode)?.expires_at ?? null,
  );
}

/** A device code waiting for a decision. */
export interface PendingCode {
  /** Client software that asked. */
  client: string;
  /** Device name it asked for. */
  device_name: string;
  created_at: number;
  expires_at: number;
  kind: "cli" | "desktop";
}

/**
 * The pending (undecided, unconsumed, unexpired) device code with this user
 * code, for the approval page.
 */
export function pendingDeviceCode(db: ServerDb, userCode: string, now: number): PendingCode | null {
  return read(db, (c) =>
    c
      .query<PendingCode, [string, number]>(
        `SELECT client, device_name, created_at, expires_at, kind FROM device_codes
                 WHERE user_code=?1 AND decision IS NULL AND consumed_at IS NULL AND expires_at>?2`,
      )
      .get(userCode, now),
  );
}
