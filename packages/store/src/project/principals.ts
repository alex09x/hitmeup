/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Principals of a project (hitmeup-store project/principals.rs): humans,
// agents, services (local, with an authorization role and functional roles),
// and remote and A2A principals (foreign: no role, no seat, no tokens; found
// by id only).

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { groupsOfTx, syncAllTx } from "./group-directory.ts";
import type { ProjectDb } from "./index.ts";

/** SQL: a principal of a local kind (may hold a seat, tokens, rights). */
export const LOCAL = "kind IN ('human','agent','service')";

/** A principal row plus its functional roles. */
export interface Principal {
  /** ULID. */
  id: string;
  /** Name, unique in the project (case-insensitive). */
  name: string;
  /** `human`, `agent` or `service` (local), or `remote` or `a2a` (foreign). */
  kind: string;
  /** Humans: the server account. */
  account_id: string | null;
  /**
   * `owner`, `admin` or `member` for the local kinds; null exactly for
   * `remote` and `a2a`, which hold no project role (never read a missing
   * role as `member`).
   */
  role: string | null;
  /** Audit right. */
  audit: boolean;
  /** Short description. */
  about: string | null;
  /** Creation time, unix ms. */
  created_at: number;
  /** Paused (agents of a removed owner). */
  paused_at: number | null;
  /** Removed from the project. */
  removed_at: number | null;
  /** Functional roles (`developer`, `ci`, …), sorted. */
  roles: string[];
}

const COLS = "id, name, kind, account_id, role, audit, about, created_at, paused_at, removed_at";

/** Whether `p` holds project role `r` (never true for `remote`/`a2a`). */
export const hasRole = (p: Principal, r: string) => p.role === r;
/** An owner or admin of the project. */
export const isAdmin = (p: Principal) => p.role === "owner" || p.role === "admin";
/** One of the local kinds: may hold a seat, tokens and rights here. */
export const isLocal = (p: Pick<Principal, "kind">) =>
  p.kind === "human" || p.kind === "agent" || p.kind === "service";

type Row = Omit<Principal, "audit" | "roles"> & { audit: number };

function withRoles(c: Database, r: Row): Principal {
  const roles = c
    .query<{ role: string }, [string]>(
      "SELECT role FROM functional_roles WHERE principal_id=?1 ORDER BY role",
    )
    .all(r.id)
    .map((x) => x.role);
  return { ...r, audit: r.audit !== 0, roles };
}

function one(c: Database, filter: string, ...args: string[]): Principal | null {
  const r = c.query<Row, string[]>(`SELECT ${COLS} FROM principals WHERE ${filter}`).get(...args);
  return r === null ? null : withRoles(c, r);
}

/**
 * Add a FOREIGN principal inside the caller's transaction; its stored name.
 * See insertForeignPrincipal.
 */
export function insertForeignTx(
  c: Database,
  p: Principal,
  remote: readonly [project: string, id: string] | null,
): string {
  if (isLocal(p) || p.role !== null) {
    throw new StoreError({
      kind: "invalid",
      message: "a foreign principal is remote or a2a, with no role",
    });
  }
  let name = `invalid/${p.id}`; // the schema refuses the other shapes
  if (p.kind === "remote" && remote !== null) name = `${remote[0]}/${remote[1]}`;
  else if (p.kind === "a2a" && remote === null) name = `a2a/${p.id}`;
  c.query(
    `INSERT INTO principals(${COLS}, remote_project_id, remote_principal_id)
             VALUES (?1,?2,?3,?4,NULL,?5,?6,?7,?8,?9,?10,?11)`,
  ).run(
    p.id,
    name,
    p.kind,
    p.account_id,
    p.audit ? 1 : 0,
    p.about,
    p.created_at,
    p.paused_at,
    p.removed_at,
    remote?.[0] ?? null,
    remote?.[1] ?? null,
  );
  return name;
}

/** Add a local principal with its roles inside the caller's transaction. */
export function insertPrincipalTx(c: Database, p: Principal): void {
  // Members only: a foreign principal never comes in this way, and a member
  // name never takes the foreign namespace (`/`).
  if (!isLocal(p)) {
    throw new StoreError({
      kind: "invalid",
      message: `${p.kind} is not a member kind (insert_foreign_principal)`,
    });
  }
  if (p.name.includes("/")) {
    throw new StoreError({ kind: "invalid", message: "a member name has no `/`" });
  }
  c.query(`INSERT INTO principals(${COLS}) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)`).run(
    p.id,
    p.name,
    p.kind,
    p.account_id,
    p.role,
    p.audit ? 1 : 0,
    p.about,
    p.created_at,
    p.paused_at,
    p.removed_at,
  );
  // The join boundary, read in the same transaction as the insert.
  c.query(
    "UPDATE principals SET joined_seq=(SELECT COALESCE(MAX(seq), 0) FROM events) WHERE id=?1",
  ).run(p.id);
  const role = c.query("INSERT INTO functional_roles(principal_id, role) VALUES (?1,?2)");
  for (const r of p.roles) role.run(p.id, r);
}

/** The event-log position at which `id` joined (0 if unknown). */
export function principalJoinedSeq(db: ProjectDb, id: string): number {
  return read(
    db,
    (c) =>
      c.query<{ s: number }, [string]>("SELECT joined_seq AS s FROM principals WHERE id=?1").get(id)
        ?.s ?? 0,
  );
}

/** Add a principal with its functional roles. */
export function insertPrincipal(db: ProjectDb, p: Principal): void {
  write(db, (c) => immediate(c, (tx) => insertPrincipalTx(tx, p)));
}

/**
 * Add a FOREIGN principal (`kind` remote or a2a, no role, no account, no
 * audit); `remote` is (its project id, its id there), required exactly for
 * `remote`. Its stored name is derived from its canonical identity, in a
 * namespace no member name can use (`<project id>/<id>`, `a2a/<id>`):
 * `p.name` is ignored. The stored name.
 */
export function insertForeignPrincipal(
  db: ProjectDb,
  p: Principal,
  remote: readonly [string, string] | null,
): string {
  return write(db, (c) => insertForeignTx(c, p, remote));
}

/** The remote principal with this identity (its project, its id there). */
export function principalByRemote(db: ProjectDb, project: string, id: string): Principal | null {
  return read(db, (c) =>
    one(c, "kind='remote' AND remote_project_id=?1 AND remote_principal_id=?2", project, id),
  );
}

/** A principal by id (removed ones included). */
export function principal(db: ProjectDb, id: string): Principal | null {
  return read(db, (c) => one(c, "id=?1", id));
}

/**
 * An active LOCAL principal by name (case-insensitive). Remote and A2A
 * principals are never found by name.
 */
export function principalByName(db: ProjectDb, name: string): Principal | null {
  return read(db, (c) => one(c, `name=?1 AND removed_at IS NULL AND ${LOCAL}`, name));
}

/** The active principal of a server account. */
export function principalByAccount(db: ProjectDb, accountId: string): Principal | null {
  return read(db, (c) => one(c, "account_id=?1 AND removed_at IS NULL", accountId));
}

/** Active LOCAL principals (the project's members), by name. */
export function listPrincipals(db: ProjectDb): Principal[] {
  return read(db, (c) =>
    c
      .query<Row, []>(
        `SELECT ${COLS} FROM principals WHERE removed_at IS NULL AND ${LOCAL} ORDER BY name`,
      )
      .all()
      .map((r) => withRoles(c, r)),
  );
}

/**
 * Change a member's authorization role and/or functional roles, as `actor`,
 * in ONE transaction that also checks the actor's CURRENT rights against
 * the target's CURRENT role: the actor must be an active owner or admin
 * (`forbidden`); granting or taking the owner role needs an owner actor;
 * the last owner cannot be demoted (`last_owner`).
 */
export function updateMember(
  db: ProjectDb,
  actor: string,
  target: string,
  role: string | null,
  roles: readonly string[] | null,
  now: number,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      // Local members only: a remote or A2A principal is neither an actor
      // nor a target here.
      const roleOf = (id: string) =>
        tx
          .query<{ role: string }, [string]>(
            `SELECT role FROM principals WHERE id=?1 AND removed_at IS NULL AND ${LOCAL}`,
          )
          .get(id)?.role;
      const actorRole = roleOf(actor);
      if (actorRole !== "owner" && actorRole !== "admin") {
        throw new StoreError({ kind: "forbidden" });
      }
      const old = roleOf(target);
      if (old === undefined) throw new StoreError({ kind: "not_found" });
      if (role !== null) {
        if ((old === "owner" || role === "owner") && actorRole !== "owner" && old !== role) {
          throw new StoreError({ kind: "forbidden" });
        }
        if (old === "owner" && role !== "owner") {
          const owners =
            tx
              .query<{ n: number }, []>(
                "SELECT COUNT(*) AS n FROM principals WHERE role='owner' AND removed_at IS NULL",
              )
              .get()?.n ?? 0;
          if (owners <= 1) throw new StoreError({ kind: "last_owner" });
        }
        tx.query("UPDATE principals SET role=?2 WHERE id=?1").run(target, role);
        audit(tx, actor, "set_role", target, `${old} -> ${role}`, now);
      }
      if (roles !== null) {
        tx.query("DELETE FROM functional_roles WHERE principal_id=?1").run(target);
        const add = tx.query(
          "INSERT OR IGNORE INTO functional_roles(principal_id, role) VALUES (?1,?2)",
        );
        for (const r of roles) add.run(target, r);
        audit(tx, actor, "set_roles", target, roles.join(","), now);
        // The roles the shared groups' directories show: logged now.
        syncAllTx(tx, groupsOfTx(tx, target), now);
      }
    }),
  );
}

/** Append to the audit log inside the caller's transaction. */
export function audit(
  c: Database,
  actor: string,
  action: string,
  target: string,
  detail: string,
  at: number,
): void {
  c.query("INSERT INTO audit_log(actor, action, target, detail, at) VALUES (?1,?2,?3,?4,?5)").run(
    actor,
    action,
    target,
    detail,
    at,
  );
}
