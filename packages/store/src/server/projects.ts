/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The project registry and the memberships index (hitmeup-store
// server/projects.rs).

import { looksLikeId } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { lookup, type Once, type OpRecord, type Replay, record } from "../ops.ts";
import { immediate } from "../tx.ts";
import type { ServerDb } from "./index.ts";

/** A registered project. */
export interface Project {
  /** ULID. */
  id: string;
  /** Unique (case-insensitive) name. */
  name: string;
  /** Creation time, unix ms. */
  created_at: number;
  state: "active" | "migrating" | "archived";
}

/** An account's membership in a project. */
export interface Membership {
  account_id: string;
  project_id: string;
  /** Principal id inside the project. */
  principal_id: string;
}

const PROJECT = "id, name, created_at, state";
const MEMBERSHIP = "account_id, project_id, principal_id";

/** Register a project (state `active`). */
export function createProject(db: ServerDb, id: string, name: string, createdAt: number): void {
  write(db, (c) =>
    c
      .query("INSERT INTO projects(id, name, created_at) VALUES (?1,?2,?3)")
      .run(id, name, createdAt),
  );
}

/** Projects by name. */
export function listProjects(db: ServerDb): Project[] {
  return read(db, (c) =>
    c.query<Project, []>(`SELECT ${PROJECT} FROM projects ORDER BY name`).all(),
  );
}

/** Put a membership in the index (idempotent: a rejoin re-adds it). */
export function putMembership(db: ServerDb, m: Membership): void {
  write(db, (c) =>
    c
      .query(
        `INSERT INTO memberships_index(account_id, project_id, principal_id) VALUES (?1,?2,?3)
                 ON CONFLICT(account_id, project_id) DO UPDATE SET principal_id=excluded.principal_id`,
      )
      .run(m.account_id, m.project_id, m.principal_id),
  );
}

/** Drop a membership from the index (the project.db stays authoritative). */
export function removeMembership(db: ServerDb, accountId: string, projectId: string): void {
  write(db, (c) =>
    c
      .query("DELETE FROM memberships_index WHERE account_id=?1 AND project_id=?2")
      .run(accountId, projectId),
  );
}

/** Add a membership to the index. */
export function addMembership(db: ServerDb, m: Membership): void {
  write(db, (c) =>
    c
      .query(
        "INSERT INTO memberships_index(account_id, project_id, principal_id) VALUES (?1,?2,?3)",
      )
      .run(m.account_id, m.project_id, m.principal_id),
  );
}

/** An account's memberships. */
export function listMemberships(db: ServerDb, accountId: string): Membership[] {
  return read(db, (c) =>
    c
      .query<Membership, [string]>(
        `SELECT ${MEMBERSHIP} FROM memberships_index WHERE account_id=?1 ORDER BY project_id`,
      )
      .all(accountId),
  );
}

/** The index entries of one project. */
export function projectMemberships(db: ServerDb, projectId: string): Membership[] {
  return read(db, (c) =>
    c
      .query<Membership, [string]>(
        `SELECT ${MEMBERSHIP} FROM memberships_index WHERE project_id=?1 ORDER BY account_id`,
      )
      .all(projectId),
  );
}

/**
 * Register a project and its creator's membership in one transaction,
 * guarded by an `Idempotency-Key` record when `op` is given: a replay (same
 * key and request) returns the stored reply and registers nothing.
 * `name_taken` when the name (case-insensitive) is used.
 */
export function registerProject(
  db: ServerDb,
  p: Project,
  creator: Membership,
  op: OpRecord | null = null,
): Once<null> {
  return write(db, (c) =>
    immediate(c, (tx): Once<null> => {
      if (op !== null) {
        const replayed = lookup(tx, op, p.created_at);
        if (replayed !== null) return { replayed };
      }
      const taken = tx.query("SELECT 1 FROM projects WHERE name=?1").get(p.name);
      if (taken !== null) throw new StoreError({ kind: "name_taken" });
      tx.query("INSERT INTO projects(id, name, created_at, state) VALUES (?1,?2,?3,?4)").run(
        p.id,
        p.name,
        p.created_at,
        p.state,
      );
      tx.query(
        "INSERT INTO memberships_index(account_id, project_id, principal_id) VALUES (?1,?2,?3)",
      ).run(creator.account_id, p.id, creator.principal_id);
      if (op !== null) record(tx, op);
      return { done: null };
    }),
  );
}

/**
 * The stored reply for an `Idempotency-Key`, if a live record exists (a
 * pre-check; the authoritative check is in the write transaction).
 */
export function replay(db: ServerDb, op: OpRecord, now: number): Replay | null {
  return read(db, (c) => lookup(c, op, now));
}

/** A project by id (a ULID-shaped key) or else by name, never both. */
export function project(db: ServerDb, key: string): Project | null {
  const byId = looksLikeId(key);
  const filter = byId ? "id=?1" : "name=?1 COLLATE NOCASE";
  const value = byId ? key.toUpperCase() : key;
  return read(db, (c) =>
    c.query<Project, [string]>(`SELECT ${PROJECT} FROM projects WHERE ${filter}`).get(value),
  );
}

/** An account's membership in one project. */
export function membership(db: ServerDb, accountId: string, projectId: string): Membership | null {
  return read(db, (c) =>
    c
      .query<Membership, [string, string]>(
        `SELECT ${MEMBERSHIP} FROM memberships_index WHERE account_id=?1 AND project_id=?2`,
      )
      .get(accountId, projectId),
  );
}
