/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Groups and their membership history (hitmeup-store project/groups.rs). A
// membership row is closed with `left_at`, never deleted, so "who was a
// member at seq N" stays answerable.

import type { Database } from "bun:sqlite";
import { looksLikeId } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { lookup, type Once, type OpRecord, record } from "../ops.ts";
import { immediate } from "../tx.ts";
import { retireGroupDeliveries, retireOwnedGroupDeliveries } from "./deliveries.ts";
import { syncTx } from "./group-directory.ts";
import type { ProjectDb } from "./index.ts";
import { audit, LOCAL } from "./principals.ts";

/** A group row. */
export interface Group {
  /** ULID. */
  id: string;
  /** Name, unique in the project. */
  name: string;
  history: "all" | "from_join";
  /** Who may pin. */
  pins: "members" | "admins";
  /** Creator principal. */
  created_by: string;
  /** Creation time, unix ms. */
  created_at: number;
  archived_at: number | null;
}

/** An active member. */
export interface GroupMember {
  principal_id: string;
  role: "admin" | "member" | "reader" | "sponsor";
  /** Join time, unix ms. */
  joined_at: number;
  /** Last event seq at join; `from_join` history shows messages after it. */
  joined_seq: number;
}

const COLS = "id, name, history, pins, created_by, created_at, archived_at";

/** The current end of the event log (the join boundary for new members). */
function logEnd(c: Database): number {
  return c.query<{ s: number }, []>("SELECT COALESCE(MAX(seq), 0) AS s FROM events").get()?.s ?? 0;
}

/**
 * An active LOCAL principal: only they take a group seat (a remote or A2A
 * principal never does, by accident or by request).
 */
function activePrincipal(c: Database, id: string): void {
  const r = c
    .query(`SELECT 1 FROM principals WHERE id=?1 AND removed_at IS NULL AND ${LOCAL}`)
    .get(id);
  if (r === null) throw new StoreError({ kind: "not_found" });
}

function seat(c: Database, gid: string, pid: string, role: string, at: number, seq: number): void {
  c.query(
    `INSERT INTO group_members(group_id, principal_id, role, joined_at, joined_seq)
                     VALUES (?1,?2,?3,?4,?5)`,
  ).run(gid, pid, role, at, seq);
}

/**
 * Create a group with its first members (principal id and role), in one
 * transaction, guarded by an `Idempotency-Key` record when `op` is given.
 * `name_taken` when the name (any case) exists.
 */
export function createGroup(
  db: ProjectDb,
  g: Group,
  members: readonly (readonly [string, string])[],
  op: OpRecord | null = null,
): Once<null> {
  return write(db, (c) =>
    immediate(c, (tx): Once<null> => {
      if (op !== null) {
        const replayed = lookup(tx, op, g.created_at);
        if (replayed !== null) return { replayed };
      }
      if (tx.query("SELECT 1 FROM groups WHERE name=?1 COLLATE NOCASE").get(g.name) !== null) {
        throw new StoreError({ kind: "name_taken" });
      }
      tx.query(`INSERT INTO groups(${COLS}) VALUES (?1,?2,?3,?4,?5,?6,?7)`).run(
        g.id,
        g.name,
        g.history,
        g.pins,
        g.created_by,
        g.created_at,
        g.archived_at,
      );
      const seq = logEnd(tx);
      for (const [pid, role] of members) {
        activePrincipal(tx, pid);
        seat(tx, g.id, pid, role, g.created_at, seq);
      }
      audit(tx, g.created_by, "create_group", g.id, g.name, g.created_at);
      if (op !== null) record(tx, op);
      return { done: null };
    }),
  );
}

/** A group by id (a ULID-shaped key) or else by name, never both. */
export function group(db: ProjectDb, key: string): Group | null {
  const byId = looksLikeId(key);
  const filter = byId ? "id=?1" : "name=?1 COLLATE NOCASE";
  return read(db, (c) =>
    c
      .query<Group, [string]>(`SELECT ${COLS} FROM groups WHERE ${filter}`)
      .get(byId ? key.toUpperCase() : key),
  );
}

/** A group by name only (`#name`). */
export function groupByName(db: ProjectDb, name: string): Group | null {
  return read(db, (c) =>
    c.query<Group, [string]>(`SELECT ${COLS} FROM groups WHERE name=?1 COLLATE NOCASE`).get(name),
  );
}

/** Groups that are not archived, by name. */
export function listGroups(db: ProjectDb): Group[] {
  return read(db, (c) =>
    c.query<Group, []>(`SELECT ${COLS} FROM groups WHERE archived_at IS NULL ORDER BY name`).all(),
  );
}

/** One group fact the stream sends: id, name, history, pins, seat role, join seq. */
export type ChatGrant = [string, string, string, string, string | null, number | null];

/**
 * The effective group facts of `who` for the stream (an auditor sees every
 * group, with its seat where it has one).
 */
export function webChatGrants(db: ProjectDb, who: string, auditor: boolean): ChatGrant[] {
  const sql = auditor
    ? `SELECT g.id,g.name,g.history,g.pins,m.role,m.joined_seq FROM groups g LEFT JOIN group_members m
             ON m.group_id=g.id AND m.principal_id=?1 AND m.left_at IS NULL WHERE g.archived_at IS NULL ORDER BY g.id`
    : `SELECT g.id,g.name,g.history,g.pins,m.role,m.joined_seq FROM group_members m JOIN groups g ON g.id=m.group_id
             WHERE m.principal_id=?1 AND m.left_at IS NULL AND g.archived_at IS NULL ORDER BY g.id`;
  return read(db, (c) => c.query(sql).values(who) as ChatGrant[]);
}

/** The active seats and read floors of one person, in stable group order. */
export function workWebSeats(
  db: ProjectDb,
  principalId: string,
): [string, string, number, string][] {
  return read(
    db,
    (c) =>
      c
        .query(
          `SELECT g.id, m.role, m.joined_seq, g.history FROM group_members m
                 JOIN groups g ON g.id=m.group_id WHERE m.principal_id=?1 AND
                 m.left_at IS NULL AND g.archived_at IS NULL ORDER BY g.id`,
        )
        .values(principalId) as [string, string, number, string][],
  );
}

/** Active members of a group, by join time. */
export function groupMembers(db: ProjectDb, groupId: string): GroupMember[] {
  return read(db, (c) =>
    c
      .query<GroupMember, [string]>(
        `SELECT principal_id, role, joined_at, joined_seq FROM group_members
                 WHERE group_id=?1 AND left_at IS NULL ORDER BY joined_at, principal_id`,
      )
      .all(groupId),
  );
}

/**
 * Add a member only if it has no active seat: a seat that exists keeps its
 * role, decided in the same transaction. Whether it was added.
 */
export function addGroupMemberIfAbsent(
  db: ProjectDb,
  groupId: string,
  principalId: string,
  role: string,
  actor: string,
  now: number,
): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => addGroupMemberIfAbsentTx(tx, groupId, principalId, role, actor, now)),
  );
}

/** `addGroupMemberIfAbsent` inside a transaction the caller already holds. */
export function addGroupMemberIfAbsentTx(
  tx: Database,
  groupId: string,
  principalId: string,
  role: string,
  actor: string,
  now: number,
): boolean {
  activePrincipal(tx, principalId);
  const seated = tx
    .query("SELECT 1 FROM group_members WHERE group_id=?1 AND principal_id=?2 AND left_at IS NULL")
    .get(groupId, principalId);
  if (seated !== null) return false;
  seat(tx, groupId, principalId, role, now, logEnd(tx));
  audit(tx, actor, "put_group_member", groupId, `${principalId} ${role}`, now);
  syncTx(tx, groupId, now);
  return true;
}

/** Add a member or change an active member's role. */
export function putGroupMember(
  db: ProjectDb,
  groupId: string,
  principalId: string,
  role: string,
  actor: string,
  now: number,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      activePrincipal(tx, principalId);
      const { changes } = tx
        .query(
          "UPDATE group_members SET role=?3 WHERE group_id=?1 AND principal_id=?2 AND left_at IS NULL",
        )
        .run(groupId, principalId, role);
      // A sponsor has no seat: what it received here can't be read.
      if (changes > 0 && role === "sponsor") retireGroupDeliveries(tx, groupId, principalId, now);
      if (changes === 0) seat(tx, groupId, principalId, role, now, logEnd(tx));
      audit(tx, actor, "put_group_member", groupId, `${principalId} ${role}`, now);
      // A shared group's directory changed with it: logged now.
      syncTx(tx, groupId, now);
    }),
  );
}

/** End an active membership; `not_found` if there is none. */
export function removeGroupMember(
  db: ProjectDb,
  groupId: string,
  principalId: string,
  actor: string,
  now: number,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      const { changes } = tx
        .query(
          "UPDATE group_members SET left_at=?3 WHERE group_id=?1 AND principal_id=?2 AND left_at IS NULL",
        )
        .run(groupId, principalId, now);
      if (changes === 0) throw new StoreError({ kind: "not_found" });
      retireGroupDeliveries(tx, groupId, principalId, now);
      retireOwnedGroupDeliveries(tx, groupId, principalId, now);
      audit(tx, actor, "remove_group_member", groupId, principalId, now);
      syncTx(tx, groupId, now);
    }),
  );
}
