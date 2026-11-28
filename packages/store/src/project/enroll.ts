/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Enrolling a machine for an agent (hitmeup-store project/enroll.rs): a
// one-time code (10 min, single use, 5 attempts), a nonce per attempt (60 s,
// single use), and the device key bound to the agent's current credential
// epoch. Only hashes of codes and nonces are stored. The proof-of-possession
// signature is checked by the caller; the store consumes code and nonce and
// creates the device atomically.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { Hash } from "../index.ts";
import { notPorted } from "../not-ported.ts";
import { immediate } from "../tx.ts";
import { currentOwner, endSessions } from "./agents.ts";
import type { ProjectDb } from "./index.ts";
import { audit } from "./principals.ts";

/** Wrong or reused tries a code survives. */
export const CODE_ATTEMPTS = 5;

/** An agent device (an enrolled machine). */
export interface AgentDevice {
  id: string;
  agent_id: string;
  epoch: number;
  name: string;
  /** Raw ed25519 public key (32 bytes). */
  public_key: Uint8Array;
  fingerprint: string;
  /** `keychain` or `file`. */
  store: string;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
}

const COLS =
  "id, agent_id, epoch, name, public_key, fingerprint, store, created_at, last_seen_at, revoked_at";

/**
 * Count an attempt on the agent's code with this hash, if usable now. A hash
 * that matches none of the agent's codes counts as a wrong attempt on every
 * live code of that agent (so guessing locks them).
 */
function useCode(c: Database, agentId: string, codeHash: Hash, now: number): void {
  const hit = c
    .query<{ attempts: number; expires_at: number; consumed_at: number | null }, [Hash, string]>(
      "SELECT attempts, expires_at, consumed_at FROM enrollment_codes WHERE code_hash=?1 AND agent_id=?2",
    )
    .get(codeHash, agentId);
  if (hit === null) {
    c.query(
      `UPDATE enrollment_codes SET attempts=attempts+1
                 WHERE agent_id=?1 AND consumed_at IS NULL AND expires_at>?2`,
    ).run(agentId, now);
    throw new StoreError({ kind: "enroll_rejected" });
  }
  if (hit.consumed_at !== null || hit.expires_at <= now || hit.attempts >= CODE_ATTEMPTS) {
    throw new StoreError({ kind: "enroll_rejected" });
  }
  c.query("UPDATE enrollment_codes SET attempts=attempts+1 WHERE code_hash=?1").run(codeHash);
}

/** Store a new enrollment code for an agent (only its hash). */
export function issueEnrollmentCode(
  db: ProjectDb,
  agentId: string,
  codeHash: Hash,
  createdBy: string,
  expiresAt: number,
  now: number,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      if (currentOwner(tx, agentId) === null) throw new StoreError({ kind: "not_found" });
      tx.query(
        "INSERT INTO enrollment_codes(code_hash, agent_id, created_by, expires_at) VALUES (?1,?2,?3,?4)",
      ).run(codeHash, agentId, createdBy, expiresAt);
      audit(tx, createdBy, "issue_enrollment_code", agentId, "", now);
    }),
  );
}

/**
 * Start an enrollment attempt: count it on the code and store a nonce.
 * `enroll_rejected` for a wrong, used, expired or locked code; the attempt
 * still counts (it is committed before the refusal).
 */
export function enrollChallenge(
  db: ProjectDb,
  agentId: string,
  codeHash: Hash,
  nonceHash: Hash,
  nonceExpiresAt: number,
  now: number,
): void {
  const refused = write(db, (c) =>
    immediate(c, (tx): StoreError | null => {
      try {
        useCode(tx, agentId, codeHash, now);
      } catch (e) {
        if (e instanceof StoreError) return e;
        throw e;
      }
      tx.query(
        "INSERT INTO enroll_nonces(nonce_hash, code_hash, expires_at) VALUES (?1,?2,?3)",
      ).run(nonceHash, codeHash, nonceExpiresAt);
      return null;
    }),
  );
  if (refused !== null) throw refused;
}

/**
 * Finish an enrollment whose proof the caller verified: consume the code and
 * the nonce and create the device under the current epoch, all at once.
 * `enroll_rejected` if either is no longer usable.
 */
export function enroll(
  db: ProjectDb,
  codeHash: Hash,
  nonceHash: Hash,
  device: AgentDevice,
  now: number,
): AgentDevice {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const ok = tx
        .query(
          `SELECT 1 FROM enroll_nonces n JOIN enrollment_codes e ON e.code_hash=n.code_hash
                 WHERE n.nonce_hash=?1 AND n.code_hash=?2 AND n.used_at IS NULL AND n.expires_at>?3
                   AND e.agent_id=?4 AND e.consumed_at IS NULL AND e.expires_at>?3 AND e.attempts<=?5`,
        )
        .get(nonceHash, codeHash, now, device.agent_id, CODE_ATTEMPTS);
      const owner = currentOwner(tx, device.agent_id);
      if (ok === null || owner === null) throw new StoreError({ kind: "enroll_rejected" });
      tx.query("UPDATE enroll_nonces SET used_at=?2 WHERE nonce_hash=?1").run(nonceHash, now);
      tx.query("UPDATE enrollment_codes SET consumed_at=?2 WHERE code_hash=?1").run(codeHash, now);
      const d: AgentDevice = {
        ...device,
        epoch: owner.epoch,
        created_at: now,
        last_seen_at: null,
        revoked_at: null,
      };
      tx.query(`INSERT INTO agent_devices(${COLS}) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)`).run(
        d.id,
        d.agent_id,
        d.epoch,
        d.name,
        d.public_key,
        d.fingerprint,
        d.store,
        d.created_at,
        d.last_seen_at,
        d.revoked_at,
      );
      audit(tx, d.agent_id, "enroll_device", d.id, d.fingerprint, now);
      return d;
    }),
  );
}

/** One device. */
export function agentDevice(db: ProjectDb, id: string): AgentDevice | null {
  return read(db, (c) =>
    c.query<AgentDevice, [string]>(`SELECT ${COLS} FROM agent_devices WHERE id=?1`).get(id),
  );
}

/** An agent's devices, oldest first (revoked ones included). */
export function agentDevices(db: ProjectDb, agentId: string): AgentDevice[] {
  return read(db, (c) =>
    c
      .query<AgentDevice, [string]>(
        `SELECT ${COLS} FROM agent_devices WHERE agent_id=?1 ORDER BY created_at, id`,
      )
      .all(agentId),
  );
}

/**
 * Revoke a device: its key stops working, its sessions end and its board
 * runners are revoked at once; its board work is retired (work_run_retire,
 * which comes with the board).
 */
export function revokeAgentDevice(
  db: ProjectDb,
  agentId: string,
  deviceId: string,
  actor: string,
  now: number,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      const { changes } = tx
        .query(
          "UPDATE agent_devices SET revoked_at=?3 WHERE id=?1 AND agent_id=?2 AND revoked_at IS NULL",
        )
        .run(deviceId, agentId, now);
      if (changes === 0) throw new StoreError({ kind: "not_found" });
      endSessions(tx, agentId, deviceId, now);
      tx.query(
        `UPDATE work_runners SET revoked_at=?3
                 WHERE agent_id=?1 AND device_id=?2 AND revoked_at IS NULL`,
      ).run(agentId, deviceId, now);
      retireDeviceRunsTx(tx, agentId, deviceId);
      audit(tx, actor, "revoke_agent_device", deviceId, agentId, now);
    }),
  );
}

/**
 * Inside a device's revoke: end every Run it holds (work_run_retire.rs
 * retire_device_tx). With no Run held there is nothing to do, as in Rust;
 * retiring one comes with the board.
 */
function retireDeviceRunsTx(tx: Database, agentId: string, deviceId: string): void {
  const held = tx
    .query("SELECT 1 FROM work_runs WHERE state='claimed' AND agent_id=?1 AND device_id=?2")
    .get(agentId, deviceId);
  if (held !== null) notPorted("work_run_retire.retire_device_tx with a claimed Run");
}
