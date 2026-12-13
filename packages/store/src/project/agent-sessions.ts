/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Agent sessions and service tokens (hitmeup-store project/agent_sessions.rs).
//
// A session is opened (and renewed) by a device signing a one-use
// challenge; the caller verifies the signature, the store checks and
// consumes the challenge atomically. A credential is live only while the
// session (or service token) is not ended, revoked or expired; its device is
// not revoked and belongs to the agent's current epoch; the agent is not
// paused or removed; and the agent's owner still has an active principal in
// this project.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { Hash } from "../index.ts";
import { immediate } from "../tx.ts";
import { currentOwner } from "./agents.ts";
import type { ProjectDb } from "./index.ts";
import { audit } from "./principals.ts";

/** An agent session. */
export interface AgentSession {
  id: string;
  agent_id: string;
  device_id: string;
  /** Display name (free text). */
  label: string;
  /** Routing alias, `s1`, `s2`, … per agent (server-allocated). */
  alias: string;
  /** Canonical JSON of the harness binding, if any. */
  binding: string | null;
  /** JSON list of scope items that narrow the session; null: the agent's full rights. */
  scope: string | null;
  generation: number;
  started_at: number;
  token_expires_at: number;
  last_seen_at: number | null;
  ended_at: number | null;
}

const COLS =
  "id, agent_id, device_id, label, binding, generation, started_at, token_expires_at, last_seen_at, ended_at, alias, scope";

type Row = Omit<AgentSession, "alias"> & { alias: string | null };
const row = (r: Row): AgentSession => ({ ...r, alias: r.alias ?? "" });

/** A service token's grant. */
export interface ServiceGrant {
  agent_id: string;
  /** JSON list of scopes, e.g. `["post:#ci"]`. */
  scope: string;
}

/** Whether `agentId` may act now: not paused or removed, its owner still present. */
function agentLive(c: Database, agentId: string): boolean {
  const owner = currentOwner(c, agentId);
  if (owner === null) return false;
  const n =
    c
      .query<{ n: number }, [string, string]>(
        `SELECT (SELECT COUNT(*) FROM principals WHERE id=?1 AND paused_at IS NULL AND removed_at IS NULL)
              * (SELECT COUNT(*) FROM principals WHERE account_id=?2 AND removed_at IS NULL) AS n`,
      )
      .get(agentId, owner.owner_account_id)?.n ?? 0;
  return n > 0;
}

/** Whether the device is not revoked and of the agent's current epoch. */
function deviceOfEpoch(c: Database, agentId: string, deviceId: string, epoch: number): boolean {
  return (
    c
      .query(
        "SELECT 1 FROM agent_devices WHERE id=?1 AND agent_id=?2 AND revoked_at IS NULL AND epoch=?3",
      )
      .get(deviceId, agentId, epoch) !== null
  );
}

/** Whether `deviceId` of `agentId` may sign now. */
export function deviceLive(c: Database, agentId: string, deviceId: string): boolean {
  const owner = currentOwner(c, agentId);
  return (
    owner !== null && deviceOfEpoch(c, agentId, deviceId, owner.epoch) && agentLive(c, agentId)
  );
}

/** Whether session `id` of `agentId` may act at `now`. */
export function sessionLive(c: Database, id: string, agentId: string, now: number): boolean {
  const device = c
    .query<{ d: string }, [string, string, number]>(
      `SELECT device_id AS d FROM sessions WHERE id=?1 AND agent_id=?2
               AND ended_at IS NULL AND token_expires_at>?3`,
    )
    .get(id, agentId, now)?.d;
  return device !== undefined && deviceLive(c, agentId, device);
}

/** Consume a challenge of `deviceId`; `challenge_rejected` if unknown, used, expired or another device's. */
function useChallenge(c: Database, deviceId: string, challengeHash: Hash, now: number): void {
  const { changes } = c
    .query(
      `UPDATE auth_challenges SET used_at=?3
         WHERE challenge_hash=?1 AND device_id=?2 AND used_at IS NULL AND expires_at>?3`,
    )
    .run(challengeHash, deviceId, now);
  if (changes !== 1) throw new StoreError({ kind: "challenge_rejected" });
}

/**
 * Store a sign-in challenge for a live device. `device_revoked` for a dead
 * device (only it may be replaced by a new enrollment), `agent_unavailable`
 * if the agent can't sign in.
 */
export function agentChallenge(
  db: ProjectDb,
  agentId: string,
  deviceId: string,
  challengeHash: Hash,
  expiresAt: number,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      const owner = currentOwner(tx, agentId);
      if (owner !== null && !deviceOfEpoch(tx, agentId, deviceId, owner.epoch)) {
        throw new StoreError({ kind: "device_revoked" });
      }
      if (!deviceLive(tx, agentId, deviceId)) throw new StoreError({ kind: "agent_unavailable" });
      tx.query(
        "INSERT INTO auth_challenges(challenge_hash, device_id, expires_at) VALUES (?1,?2,?3)",
      ).run(challengeHash, deviceId, expiresAt);
    }),
  );
}

/** The device a pending challenge was issued to (to verify its signature first). */
export function challengeDevice(
  db: ProjectDb,
  challengeHash: Hash,
  now: number,
): { device_id: string; expires_at: number } | null {
  return read(db, (c) =>
    c
      .query<{ device_id: string; expires_at: number }, [Hash, number]>(
        "SELECT device_id, expires_at FROM auth_challenges WHERE challenge_hash=?1 AND used_at IS NULL AND expires_at>?2",
      )
      .get(challengeHash, now),
  );
}

/** Open a session: consume the challenge, check the device and agent, store the session with its token hash. */
export function openSession(
  db: ProjectDb,
  challengeHash: Hash,
  s: AgentSession,
  tokenHash: Hash,
  now: number,
): AgentSession {
  return write(db, (c) =>
    immediate(c, (tx) => {
      useChallenge(tx, s.device_id, challengeHash, now);
      if (!deviceLive(tx, s.agent_id, s.device_id))
        throw new StoreError({ kind: "agent_unavailable" });
      // The next alias of this agent, never reused.
      const n =
        tx
          .query<{ n: number }, [string]>(
            "SELECT COALESCE(MAX(CAST(SUBSTR(alias, 2) AS INTEGER)), 0) + 1 AS n FROM sessions WHERE agent_id=?1",
          )
          .get(s.agent_id)?.n ?? 1;
      const opened: AgentSession = {
        ...s,
        generation: 1,
        started_at: now,
        last_seen_at: now,
        ended_at: null,
        alias: `s${n}`,
      };
      tx.query(
        `INSERT INTO sessions(id, agent_id, device_id, label, token_hash, binding, generation, started_at,
                   token_expires_at, last_seen_at, alias, scope) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)`,
      ).run(
        opened.id,
        opened.agent_id,
        opened.device_id,
        opened.label,
        tokenHash,
        opened.binding,
        opened.generation,
        opened.started_at,
        opened.token_expires_at,
        opened.last_seen_at,
        opened.alias,
        opened.scope,
      );
      tx.query("UPDATE agent_devices SET last_seen_at=?2 WHERE id=?1").run(opened.device_id, now);
      audit(tx, opened.agent_id, "open_session", opened.id, opened.device_id, now);
      return opened;
    }),
  );
}

const byToken = (c: Database, tokenHash: Hash, now: number) =>
  c
    .query<Row, [Hash, number]>(
      `SELECT ${COLS} FROM sessions WHERE token_hash=?1 AND ended_at IS NULL AND token_expires_at>?2`,
    )
    .get(tokenHash, now);

/**
 * Renew the live session behind `oldTokenHash` with a fresh challenge signed
 * by ITS device: a new token (the old one stops working), the next
 * generation, the same alias, compared-and-swapped inside this transaction.
 * The binding must be unchanged.
 */
export function renewSession(
  db: ProjectDb,
  oldTokenHash: Hash,
  challengeHash: Hash,
  binding: string | null,
  tokenHash: Hash,
  tokenExpiresAt: number,
  now: number,
): AgentSession {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const s = byToken(tx, oldTokenHash, now);
      if (s === null) throw new StoreError({ kind: "agent_unavailable" });
      useChallenge(tx, s.device_id, challengeHash, now);
      if (s.binding !== binding) throw new StoreError({ kind: "challenge_rejected" });
      if (!deviceLive(tx, s.agent_id, s.device_id))
        throw new StoreError({ kind: "agent_unavailable" });
      const { changes } = tx
        .query(
          `UPDATE sessions SET token_hash=?2, generation=generation+1, token_expires_at=?3, last_seen_at=?4
                 WHERE id=?1 AND token_hash=?5`,
        )
        .run(s.id, tokenHash, tokenExpiresAt, now, oldTokenHash);
      if (changes !== 1) throw new StoreError({ kind: "agent_unavailable" });
      tx.query("UPDATE agent_devices SET last_seen_at=?2 WHERE id=?1").run(s.device_id, now);
      const renewed = tx.query<Row, [string]>(`SELECT ${COLS} FROM sessions WHERE id=?1`).get(s.id);
      if (renewed === null) throw new StoreError({ kind: "not_found" });
      return row(renewed);
    }),
  );
}

/** The live session behind a token, if any. */
export function sessionByToken(db: ProjectDb, tokenHash: Hash, now: number): AgentSession | null {
  return read(db, (c) => {
    const s = byToken(c, tokenHash, now);
    return s !== null && deviceLive(c, s.agent_id, s.device_id) ? row(s) : null;
  });
}

/** One session (ended ones included). */
export function agentSession(db: ProjectDb, id: string): AgentSession | null {
  const s = read(db, (c) =>
    c.query<Row, [string]>(`SELECT ${COLS} FROM sessions WHERE id=?1`).get(id),
  );
  return s === null ? null : row(s);
}

/** End the session only if the caller still holds its current token. */
export function endSessionByToken(db: ProjectDb, token: Hash, now: number): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const s = byToken(tx, token, now);
      if (s === null) return false;
      tx.query("UPDATE sessions SET ended_at=?2 WHERE id=?1").run(s.id, now);
      return true;
    }),
  );
}

/** End a session (sign out). */
export function endSession(db: ProjectDb, id: string, now: number): void {
  write(db, (c) =>
    c.query("UPDATE sessions SET ended_at=?2 WHERE id=?1 AND ended_at IS NULL").run(id, now),
  );
}

/**
 * Issue a service token for a `service`; with `rotate`, every earlier token
 * of that service is revoked in the same transaction.
 */
export function issueServiceToken(
  db: ProjectDb,
  agentId: string,
  tokenHash: Hash,
  scope: string,
  rotate: boolean,
  actor: string,
  now: number,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      const kind = tx
        .query<{ kind: string }, [string]>(
          "SELECT kind FROM principals WHERE id=?1 AND removed_at IS NULL",
        )
        .get(agentId)?.kind;
      if (kind !== "service") {
        throw new StoreError({ kind: "invalid", message: "service tokens are for services only" });
      }
      if (rotate) {
        tx.query(
          "UPDATE service_tokens SET revoked_at=?2 WHERE agent_id=?1 AND revoked_at IS NULL",
        ).run(agentId, now);
      }
      tx.query(
        "INSERT INTO service_tokens(token_hash, agent_id, scope, created_at) VALUES (?1,?2,?3,?4)",
      ).run(tokenHash, agentId, scope, now);
      audit(tx, actor, "issue_service_token", agentId, scope, now);
    }),
  );
}

/** The grant behind a live service token. */
export function serviceByToken(db: ProjectDb, tokenHash: Hash): ServiceGrant | null {
  return read(db, (c) => {
    const g = c
      .query<ServiceGrant, [Hash]>(
        "SELECT agent_id, scope FROM service_tokens WHERE token_hash=?1 AND revoked_at IS NULL",
      )
      .get(tokenHash);
    return g !== null && agentLive(c, g.agent_id) ? g : null;
  });
}
