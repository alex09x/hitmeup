/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Account-owned machines (hitmeup-store server/workers.rs). Revocation and
// proof consumption serialize on the writer.

import type { Database } from "bun:sqlite";
import { reportToWire, ulid, WorkerReport } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { Hash } from "../index.ts";
import { transaction } from "../tx.ts";
import type { ServerDb } from "./index.ts";

/** An enrolled machine, revoked ones included in owner listings. */
export interface Worker {
  /** Machine id. */
  id: string;
  /** Account owner. */
  account_id: string;
  /** Display name. */
  name: string;
  /** Raw Ed25519 public key. */
  public_key: Uint8Array;
  /** Last successful machine activity, unix ms. */
  last_seen_at: number | null;
  /** Revocation time, unix ms. */
  revoked_at: number | null;
  /** Last validated capability report. */
  report: WorkerReport | null;
}

const COLS = "id,account_id,name,public_key,last_seen_at,revoked_at,report";

type WorkerRow = Omit<Worker, "report"> & { report: string | null };

function row(r: WorkerRow): Worker {
  if (r.report === null) return { ...r, report: null };
  let json: unknown;
  try {
    json = JSON.parse(r.report);
  } catch (e) {
    throw new StoreError({ kind: "sqlite", message: `workers.report: ${String(e)}` });
  }
  const report = WorkerReport.safeParse(json);
  if (!report.success) {
    throw new StoreError({ kind: "sqlite", message: `workers.report: ${report.error.message}` });
  }
  return { ...r, report: report.data };
}

const one = (c: Database, where: string, arg: string | Uint8Array): Worker | null => {
  const r = c
    .query<WorkerRow, [string | Uint8Array]>(`SELECT ${COLS} FROM workers WHERE ${where}`)
    .get(arg);
  return r === null ? null : row(r);
};

function live(c: Database, id: string): boolean {
  return (
    c
      .query(
        `SELECT 1 FROM workers w JOIN accounts a ON a.id=w.account_id
           WHERE w.id=?1 AND w.revoked_at IS NULL AND a.disabled_at IS NULL`,
      )
      .get(id) !== null
  );
}

/** A machine by id. */
export function worker(db: ServerDb, id: string): Worker | null {
  return read(db, (c) => one(c, "id=?1", id));
}

/** All machines owned by this account, revoked entries included. */
export function workersOf(db: ServerDb, account: string): Worker[] {
  return read(db, (c) =>
    c
      .query<WorkerRow, [string]>(`SELECT ${COLS} FROM workers WHERE account_id=?1 ORDER BY id`)
      .all(account)
      .map(row),
  );
}

/** Enrollment is idempotent for an owner and key, and never revives a revoked key. */
export function enrollWorker(
  db: ServerDb,
  account: string,
  name: string,
  key: Uint8Array,
  now: number,
): Worker {
  return write(db, (c) =>
    transaction(c, "DEFERRED", (tx) => {
      const enabled = tx
        .query("SELECT 1 FROM accounts WHERE id=?1 AND disabled_at IS NULL")
        .get(account);
      if (enabled === null) throw new StoreError({ kind: "forbidden" });
      const old = one(tx, "public_key=?1", key);
      if (old !== null) {
        if (old.account_id !== account) throw new StoreError({ kind: "forbidden" });
        return old;
      }
      const id = ulid();
      tx.query(
        "INSERT INTO workers(id,account_id,name,public_key,created_at) VALUES(?1,?2,?3,?4,?5)",
      ).run(id, account, name, key, now);
      const made = one(tx, "id=?1", id);
      if (made === null) throw new StoreError({ kind: "not_found" });
      return made;
    }),
  );
}

/** Revocation immediately invalidates every proof and session of an owned machine. */
export function revokeWorker(db: ServerDb, account: string, id: string, now: number): boolean {
  return write(db, (c) =>
    transaction(c, "DEFERRED", (tx) => {
      const { changes } = tx
        .query(
          "UPDATE workers SET revoked_at=COALESCE(revoked_at,?3) WHERE id=?1 AND account_id=?2",
        )
        .run(id, account, now);
      if (changes === 1) {
        tx.query("DELETE FROM worker_challenges WHERE worker_id=?1").run(id);
        tx.query("DELETE FROM worker_sessions WHERE worker_id=?1").run(id);
      }
      return changes === 1;
    }),
  );
}

/** Add a one-use nonce without invalidating other live proofs or sessions. */
export function workerChallenge(
  db: ServerDb,
  id: string,
  hash: Hash,
  nonce: string,
  expires: number,
  now: number,
): void {
  write(db, (c) =>
    transaction(c, "DEFERRED", (tx) => {
      if (!live(tx, id)) throw new StoreError({ kind: "challenge_rejected" });
      tx.query("DELETE FROM worker_challenges WHERE expires_at<=?1").run(now);
      tx.query("DELETE FROM worker_sessions WHERE expires_at<=?1").run(now);
      tx.query("INSERT INTO worker_challenges VALUES(?1,?2,?3,?4)").run(hash, id, nonce, expires);
    }),
  );
}

/** Nonce lookup is bound to the exact machine and enabled owner. */
export function workerNonce(db: ServerDb, id: string, hash: Hash, now: number): string | null {
  return read(db, (c) => {
    if (!live(c, id)) return null;
    return (
      c
        .query<{ nonce: string }, [string, Hash, number]>(
          "SELECT nonce FROM worker_challenges WHERE worker_id=?1 AND challenge_hash=?2 AND expires_at>?3",
        )
        .get(id, hash, now)?.nonce ?? null
    );
  });
}

/** After signature verification, atomically consume the proof and issue a session. */
export function openWorkerSession(
  db: ServerDb,
  id: string,
  challenge: Hash,
  token: Hash,
  expires: number,
  now: number,
): void {
  write(db, (c) =>
    transaction(c, "DEFERRED", (tx) => {
      if (!live(tx, id)) throw new StoreError({ kind: "challenge_rejected" });
      const { changes } = tx
        .query(
          "DELETE FROM worker_challenges WHERE worker_id=?1 AND challenge_hash=?2 AND expires_at>?3",
        )
        .run(id, challenge, now);
      if (changes !== 1) throw new StoreError({ kind: "challenge_rejected" });
      tx.query("INSERT INTO worker_sessions VALUES(?1,?2,?3)").run(token, id, expires);
      tx.query("UPDATE workers SET last_seen_at=?2 WHERE id=?1").run(id, now);
    }),
  );
}

/** A hashed machine session resolves only while its owner and machine are live. */
export function resolveWorkerSession(
  db: ServerDb,
  hash: Hash,
  now: number,
): { worker_id: string; account_id: string } | null {
  return read(db, (c) =>
    c
      .query<{ worker_id: string; account_id: string }, [Hash, number]>(
        `SELECT w.id AS worker_id, w.account_id AS account_id FROM worker_sessions s
            JOIN workers w ON w.id=s.worker_id JOIN accounts a ON a.id=w.account_id
            WHERE s.token_hash=?1 AND s.expires_at>?2 AND w.revoked_at IS NULL AND a.disabled_at IS NULL`,
      )
      .get(hash, now),
  );
}

/**
 * Publish validated metadata with an atomic session and ownership check. It
 * is stored as the Rust server writes it (`reportToWire`). A report with a
 * `seq` is kept only when the stored report has none or a lower one (the
 * fence of the drain reports); an older one is dropped and gives `"stale"`.
 * A report without a `seq` is always kept, but it carries the stored `seq`
 * over, so the fence survives it and a late older request stays stale.
 */
export function reportWorker(
  db: ServerDb,
  id: string,
  account: string,
  hash: Hash,
  report: WorkerReport,
  now: number,
): boolean | "stale" {
  const checked = WorkerReport.safeParse(report);
  if (!checked.success) throw new StoreError({ kind: "invalid", message: "worker report" });
  const json = JSON.stringify(reportToWire(checked.data));
  const seq = checked.data.seq ?? null;
  const owned = `WHERE id=?1 AND account_id=?2
            AND revoked_at IS NULL AND EXISTS(SELECT 1 FROM accounts WHERE id=?2 AND disabled_at IS NULL)
            AND EXISTS(SELECT 1 FROM worker_sessions WHERE token_hash=?3 AND worker_id=?1 AND expires_at>?5)`;
  return write(db, (c) => {
    const changed = c
      .query(
        `UPDATE workers SET report=CASE
              WHEN ?6 IS NULL AND json_extract(report,'$.seq') IS NOT NULL
              THEN json_set(?4,'$.seq',json_extract(report,'$.seq')) ELSE ?4 END,
            last_seen_at=?5 ${owned}
            AND (?6 IS NULL OR report IS NULL OR COALESCE(json_extract(report,'$.seq'),-1)<?6)`,
      )
      .run(id, account, hash, json, now, seq).changes;
    if (changed === 1) return true;
    if (seq === null) return false;
    const kept = c.query(`SELECT 1 AS x FROM workers ${owned}`).get(id, account, hash, json, now);
    return kept === null ? false : "stale";
  });
}
