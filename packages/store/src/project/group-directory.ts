/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The shared group's directory in its log (hitmeup-store
// project/group_directory.rs): every seat, local and remote, by its
// canonical identity, with the display name, kind and functional-role
// snapshot used for addressing; a remote seat also with its grant. Logged as
// a `directory.changed` entry (the whole directory) whenever it differs from
// the one logged last: before each message the group logs, and before each
// page is read.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { appendGroupEvent, canon } from "./group-log.ts";
import type { ProjectDb } from "./index.ts";
import { LOCAL } from "./principals.ts";

/**
 * SQL: the canonical directory of group `?1` (JSON text), members in a fixed
 * order: local non-sponsor seats and approved remote seats over active links.
 */
function directorySql(): string {
  const p = canon("p");
  return `SELECT json_object('kind', 'directory.changed', 'group_id', ?1,
           'members', json((SELECT json_group_array(json(m)) FROM (SELECT m FROM (
             SELECT json_object('principal', json(${p}), 'name', p.name, 'kind', p.kind,
                      'roles', json((SELECT json_group_array(role) FROM (
                        SELECT role FROM functional_roles WHERE principal_id = p.id ORDER BY role)))) AS m
               FROM group_members gm JOIN principals p ON p.id = gm.principal_id
               WHERE gm.group_id=?1 AND gm.left_at IS NULL AND gm.role <> 'sponsor'
                 AND p.removed_at IS NULL AND p.${LOCAL}
             UNION ALL
             SELECT json_object('principal', json(${p}), 'name', COALESCE(s.display_name, ''),
                      'kind', 'remote', 'roles', json(s.roles), 'grant', s.grant_epoch)
               FROM remote_seats s JOIN links l ON l.id = s.link_id
               JOIN principals p ON p.id = s.principal_id
               WHERE s.group_id=?1 AND s.approved=1 AND l.state='active' AND p.kind='remote'
                 AND p.remote_project_id = l.peer_project_id)
           ORDER BY m)))) AS body`;
}

/** Shared group `gid`'s directory now and its digest; null if it isn't shared. */
function currentTx(c: Database, gid: string): { body: string; digest: string } | null {
  if (c.query("SELECT 1 FROM shared_groups WHERE group_id=?1").get(gid) === null) return null;
  const body = c.query<{ body: string }, [string]>(directorySql()).get(gid)?.body ?? "";
  return { body, digest: createHash("sha256").update(body, "utf8").digest("hex") };
}

/**
 * The revision of shared group `gid`'s directory as it is now, inside the
 * caller's transaction; null if it isn't shared. It is MONOTONIC: the
 * position of the directory logged last with the digest of what it shows
 * now (a change not logged yet shows too).
 */
export function revTx(c: Database, gid: string): string | null {
  const now = currentTx(c, gid);
  if (now === null) return null;
  const at = c
    .query<{ at: number | null }, [string]>(
      "SELECT MAX(gseq) AS at FROM group_events WHERE group_id=?1 AND kind='directory.changed'",
    )
    .get(gid)?.at;
  return `${at ?? 0}:${now.digest}`;
}

/**
 * Whether recipient `principalId` is still reached in group `gid`: a person,
 * or an agent or service whose owner holds a seat there (any role, a
 * sponsor's included). The project's own group reaches everyone.
 */
export function reachedTx(c: Database, gid: string, principalId: string): boolean {
  const r = c
    .query<{ ok: number }, [string, string]>(
      `SELECT p.kind = 'human' OR ?1 = (SELECT value FROM meta WHERE key='project_id') OR EXISTS (
           SELECT 1 FROM ownership o
             JOIN principals op ON op.account_id = o.owner_account_id AND op.removed_at IS NULL
             JOIN group_members ogm ON ogm.principal_id = op.id AND ogm.group_id = ?1 AND ogm.left_at IS NULL
           WHERE o.agent_id = p.id AND o.until IS NULL) AS ok
         FROM principals p WHERE p.id = ?2`,
    )
    .get(gid, principalId);
  return Boolean(r?.ok);
}

/** The shared groups `principalId` holds a seat in, inside the caller's transaction. */
export function groupsOfTx(c: Database, principalId: string): string[] {
  return c
    .query<{ g: string }, [string]>(
      `SELECT gm.group_id AS g FROM group_members gm JOIN shared_groups s ON s.group_id = gm.group_id
         WHERE gm.principal_id=?1 AND gm.left_at IS NULL`,
    )
    .all(principalId)
    .map((r) => r.g);
}

/** syncTx for each of `groups`. */
export function syncAllTx(c: Database, groups: readonly string[], at: number): void {
  for (const g of groups) syncTx(c, g, at);
}

/**
 * Log shared group `gid`'s directory if it changed since the one logged
 * last, inside the caller's transaction; its gseq if one was logged.
 */
export function syncTx(c: Database, gid: string, at: number): number | null {
  const now = currentTx(c, gid);
  if (now === null) return null; // not shared
  const last = c
    .query<{ d: string | null }, [string]>(
      "SELECT directory_digest AS d FROM shared_groups WHERE group_id=?1",
    )
    .get(gid)?.d;
  if (last === now.digest) return null;
  const gseq = appendGroupEvent(c, gid, "directory.changed", null, null, now.body, at);
  c.query("UPDATE shared_groups SET directory_digest=?2 WHERE group_id=?1").run(gid, now.digest);
  return gseq;
}

/**
 * The revision of shared group `gid`'s directory now (logged if it changed),
 * for a send to resolve its fan-out against; null if it isn't shared.
 */
export function directoryRev(db: ProjectDb, gid: string, now: number): string | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      syncTx(tx, gid, now);
      return revTx(tx, gid);
    }),
  );
}

/**
 * The grant of this project's member `principalId`'s approved seat in
 * replica `localGid`, as the owner's directory last said; null without one.
 */
export function replicaSeatGrant(
  db: ProjectDb,
  localGid: string,
  principalId: string,
): number | null {
  return read(
    db,
    (c) =>
      c
        .query<{ g: number }, [string, string]>(
          `SELECT json_extract(m.value, '$.grant') AS g FROM replica_groups r, json_each(r.directory, '$.members') m
                 WHERE r.local_group_id=?1
                   AND json_extract(m.value, '$.principal.project_id') = (SELECT value FROM meta WHERE key='project_id')
                   AND json_extract(m.value, '$.principal.principal_id') = ?2
                   AND json_type(m.value, '$.grant') = 'integer'`,
        )
        .get(localGid, principalId)?.g ?? null,
  );
}

/** The directory a replica applied last for `localGid` (its `members` JSON), if any. */
export function replicaDirectory(db: ProjectDb, localGid: string): string | null {
  return read(
    db,
    (c) =>
      c
        .query<{ m: string | null }, [string]>(
          "SELECT json_extract(directory, '$.members') AS m FROM replica_groups WHERE local_group_id=?1",
        )
        .get(localGid)?.m ?? null,
  );
}
