/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Agents and services (hitmeup-store project/agents.rs): a principal of kind
// `agent` / `service` with a versioned human owner (an account), pause, and
// a self-reported profile (about, skills) plus the owner's wake policy.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { releaseLapsed } from "./leases.ts";
import { audit, insertPrincipalTx, type Principal } from "./principals.ts";

/** The current owner of an agent. */
export interface Ownership {
  /** The owner's account id. */
  owner_account_id: string;
  /** The credential epoch: devices enrolled under another epoch are void. */
  epoch: number;
}

/** What an agent update changes; an absent field stays as it is. */
export interface AgentUpdate {
  /** Null clears it. */
  about?: string | null;
  /** Replaces the skills. */
  skills?: readonly string[];
  /** Replaces the wake policy (sender rules). */
  wake_from?: readonly string[];
}

/** What every new agent or service may do; broadcast, urgent and invite need an admin. */
export const DEFAULT_CAPABILITIES = ["post", "dm"] as const;

/** Every capability there is. */
export const CAPABILITIES: readonly string[] = ["post", "dm", "broadcast", "urgent", "invite"];

/** Replace the capabilities of `agentId`. */
export function setCapabilities(
  c: Database,
  agentId: string,
  caps: readonly string[],
  by: string,
  now: number,
): void {
  const bad = caps.find((x) => !CAPABILITIES.includes(x));
  if (bad !== undefined)
    throw new StoreError({ kind: "invalid", message: `capability ${JSON.stringify(bad)}` });
  c.query("DELETE FROM capabilities WHERE principal_id=?1").run(agentId);
  const add = c.query(
    "INSERT OR IGNORE INTO capabilities(principal_id, capability, granted_by, granted_at) VALUES (?1,?2,?3,?4)",
  );
  for (const x of caps) add.run(agentId, x, by, now);
}

export function defaultCapabilities(c: Database, agentId: string, by: string, now: number): void {
  setCapabilities(c, agentId, DEFAULT_CAPABILITIES, by, now);
}

export function currentOwner(c: Database, agentId: string): Ownership | null {
  return c
    .query<Ownership, [string]>(
      "SELECT owner_account_id, epoch FROM ownership WHERE agent_id=?1 AND until IS NULL",
    )
    .get(agentId);
}

/** End every open session of an agent (optionally only on one device). */
export function endSessions(
  c: Database,
  agentId: string,
  deviceId: string | null,
  now: number,
): void {
  c.query(
    "UPDATE sessions SET ended_at=?3 WHERE agent_id=?1 AND ended_at IS NULL AND (?2 IS NULL OR device_id=?2)",
  ).run(agentId, deviceId, now);
  // Their leases go back to the agent's other sessions at once.
  releaseLapsed(c, now);
}

/** Write the profile fields an update sets, inside the caller's transaction. */
export function applyProfile(c: Database, agentId: string, u: AgentUpdate): void {
  if (u.about !== undefined)
    c.query("UPDATE principals SET about=?2 WHERE id=?1").run(agentId, u.about);
  if (u.skills !== undefined) {
    c.query("DELETE FROM skills WHERE principal_id=?1").run(agentId);
    const add = c.query("INSERT OR IGNORE INTO skills(principal_id, skill) VALUES (?1,?2)");
    for (const s of u.skills) add.run(agentId, s);
  }
  if (u.wake_from !== undefined) {
    c.query("DELETE FROM sender_policies WHERE agent_id=?1").run(agentId);
    const add = c.query("INSERT OR IGNORE INTO sender_policies(agent_id, rule) VALUES (?1,?2)");
    for (const r of u.wake_from) add.run(agentId, r);
  }
}

const list = (db: ProjectDb, sql: string, id: string) =>
  read(db, (c) =>
    c
      .query<{ v: string }, [string]>(sql)
      .all(id)
      .map((r) => r.v),
  );

/**
 * Create an agent or service owned by `ownerAccountId` (epoch 1).
 * `name_taken` if any principal has the name.
 */
export function createAgent(
  db: ProjectDb,
  p: Principal,
  ownerAccountId: string,
  actor: string,
  now: number,
): void {
  if ((p.kind !== "agent" && p.kind !== "service") || p.account_id !== null) {
    throw new StoreError({
      kind: "invalid",
      message: "an agent has kind agent|service and no account",
    });
  }
  write(db, (c) =>
    immediate(c, (tx) => {
      if (tx.query("SELECT 1 FROM principals WHERE name=?1").get(p.name) !== null) {
        throw new StoreError({ kind: "name_taken" });
      }
      insertPrincipalTx(tx, p);
      tx.query(
        "INSERT INTO ownership(agent_id, owner_account_id, epoch, since) VALUES (?1,?2,1,?3)",
      ).run(p.id, ownerAccountId, now);
      defaultCapabilities(tx, p.id, actor, now);
      audit(tx, actor, "create_agent", p.id, `${p.kind} ${p.name}`, now);
    }),
  );
}

/** The capabilities of an agent or service, sorted. */
export function capabilities(db: ProjectDb, agentId: string): string[] {
  return list(
    db,
    "SELECT capability AS v FROM capabilities WHERE principal_id=?1 ORDER BY capability",
    agentId,
  );
}

/** The agent's current owner, if it is an agent. */
export function agentOwner(db: ProjectDb, agentId: string): Ownership | null {
  return read(db, (c) => currentOwner(c, agentId));
}

/** Pause (all sessions end at once) or resume an agent. */
export function setAgentPaused(
  db: ProjectDb,
  agentId: string,
  paused: boolean,
  actor: string,
  now: number,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      if (currentOwner(tx, agentId) === null) throw new StoreError({ kind: "not_found" });
      tx.query("UPDATE principals SET paused_at=?2 WHERE id=?1 AND removed_at IS NULL").run(
        agentId,
        paused ? now : null,
      );
      if (paused) endSessions(tx, agentId, null, now);
      audit(tx, actor, paused ? "pause_agent" : "resume_agent", agentId, "", now);
    }),
  );
}

/** Change the profile and wake policy of an agent. */
export function updateAgent(
  db: ProjectDb,
  agentId: string,
  u: AgentUpdate,
  actor: string,
  now: number,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      if (currentOwner(tx, agentId) === null) throw new StoreError({ kind: "not_found" });
      applyProfile(tx, agentId, u);
      audit(tx, actor, "update_agent", agentId, "", now);
    }),
  );
}

/** An agent's skills, sorted. */
export function skills(db: ProjectDb, principalId: string): string[] {
  return list(
    db,
    "SELECT skill AS v FROM skills WHERE principal_id=?1 ORDER BY skill",
    principalId,
  );
}

/** An agent's wake policy (sender rules), sorted; empty = everyone. */
export function wakeFrom(db: ProjectDb, agentId: string): string[] {
  return list(db, "SELECT rule AS v FROM sender_policies WHERE agent_id=?1 ORDER BY rule", agentId);
}

/** Agents owned by `accountId`, as principal ids. */
export function agentsOf(db: ProjectDb, accountId: string): string[] {
  return list(
    db,
    "SELECT agent_id AS v FROM ownership WHERE owner_account_id=?1 AND until IS NULL ORDER BY agent_id",
    accountId,
  );
}
