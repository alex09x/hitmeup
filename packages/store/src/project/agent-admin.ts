/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Creating and editing agents on behalf of a member (hitmeup-store
// project/agent_admin.rs), with the rights checked against the actor's
// CURRENT state in the same transaction as every write:
// - functional roles (at creation or later) need a project owner or admin;
// - the profile (about, skills, wake policy) needs the agent's owner;
// - a mixed edit is all or nothing.

import type { Database } from "bun:sqlite";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { lookup, type Once, type OpRecord, record } from "../ops.ts";
import { immediate } from "../tx.ts";
import {
  type AgentUpdate,
  applyProfile,
  currentOwner,
  defaultCapabilities,
  setCapabilities,
} from "./agents.ts";
import { groupsOfTx, syncAllTx } from "./group-directory.ts";
import type { ProjectDb } from "./index.ts";
import { audit, insertPrincipalTx, LOCAL, type Principal } from "./principals.ts";

type Actor = { role: string; account_id: string | null };

/** The role and account of an active local actor, else `forbidden`. */
function actor(c: Database, id: string): Actor {
  const a = c
    .query<Actor, [string]>(
      `SELECT role, account_id FROM principals WHERE id=?1 AND removed_at IS NULL AND ${LOCAL}`,
    )
    .get(id);
  if (a === null) throw new StoreError({ kind: "forbidden" });
  return a;
}

const isAdmin = (role: string) => role === "owner" || role === "admin";

function setRoles(c: Database, id: string, roles: readonly string[]): void {
  c.query("DELETE FROM functional_roles WHERE principal_id=?1").run(id);
  const add = c.query("INSERT OR IGNORE INTO functional_roles(principal_id, role) VALUES (?1,?2)");
  for (const r of roles) add.run(id, r);
}

/**
 * Create an agent or service owned by the actor's account, with its initial
 * skills (and roles, if the actor is an admin), and the `Idempotency-Key`
 * record, in one transaction. `render` builds the stored reply (pure).
 */
export function createAgentOnce(
  db: ProjectDb,
  p: Principal,
  skills: readonly string[],
  actorId: string,
  now: number,
  op: OpRecord | null,
  render: () => string,
): Once<null> {
  if ((p.kind !== "agent" && p.kind !== "service") || p.account_id !== null) {
    throw new StoreError({
      kind: "invalid",
      message: "an agent has kind agent|service and no account",
    });
  }
  return write(db, (c) =>
    immediate(c, (tx): Once<null> => {
      if (op !== null) {
        const replayed = lookup(tx, op, now);
        if (replayed !== null) return { replayed };
      }
      const { role, account_id: account } = actor(tx, actorId);
      if (account === null) throw new StoreError({ kind: "forbidden" });
      if (p.roles.length > 0 && !isAdmin(role)) throw new StoreError({ kind: "forbidden" });
      if (tx.query("SELECT 1 FROM principals WHERE name=?1").get(p.name) !== null) {
        throw new StoreError({ kind: "name_taken" });
      }
      insertPrincipalTx(tx, p);
      tx.query(
        "INSERT INTO ownership(agent_id, owner_account_id, epoch, since) VALUES (?1,?2,1,?3)",
      ).run(p.id, account, now);
      applyProfile(tx, p.id, { skills });
      defaultCapabilities(tx, p.id, actorId, now);
      audit(tx, actorId, "create_agent", p.id, `${p.kind} ${p.name}`, now);
      if (op !== null) record(tx, { ...op, response: render() });
      return { done: null };
    }),
  );
}

/**
 * Edit an agent: the profile (owner only), roles and capabilities (admins
 * only), all in one transaction; any refusal leaves everything unchanged.
 */
export function editAgent(
  db: ProjectDb,
  actorId: string,
  agentId: string,
  u: AgentUpdate,
  roles: readonly string[] | null,
  caps: readonly string[] | null,
  now: number,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      const { role, account_id: account } = actor(tx, actorId);
      const owner = currentOwner(tx, agentId);
      if (owner === null) throw new StoreError({ kind: "not_found" });
      const profile = u.about !== undefined || u.skills !== undefined || u.wake_from !== undefined;
      if (profile && account !== owner.owner_account_id)
        throw new StoreError({ kind: "forbidden" });
      if ((roles !== null || caps !== null) && !isAdmin(role))
        throw new StoreError({ kind: "forbidden" });
      applyProfile(tx, agentId, u);
      if (roles !== null) {
        setRoles(tx, agentId, roles);
        syncAllTx(tx, groupsOfTx(tx, agentId), now);
      }
      if (caps !== null) setCapabilities(tx, agentId, caps, actorId, now);
      audit(tx, actorId, "edit_agent", agentId, "", now);
    }),
  );
}
