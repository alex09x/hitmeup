/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Replicas of groups that linked projects share with this one
// (hitmeup-store project/replica.rs). Each owner group a link shares IN is
// shown by a LOCAL group (`<peer>-<group>`), made with the link in the same
// transaction (the admin who made the link is seated in it).

import type { Database } from "bun:sqlite";
import { ulid } from "@hitmeup/proto";
import { read } from "../conn.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { activeTx, type Link } from "./links.ts";
import { LOCAL } from "./principals.ts";

/** One replica: the owner group it shows and how far it is applied. */
export interface ReplicaGroup {
  owner_project_id: string;
  /** The owner's group id. */
  group_id: string;
  link_id: string;
  /** The local group that shows it. */
  local_group_id: string;
  /** 0 until the first page. */
  epoch: number;
  /** The last gseq applied. */
  watermark: number;
}

export const COLS = "owner_project_id, group_id, link_id, local_group_id, epoch, watermark";

/**
 * Whether `s` is a canonical id: a ULID in its uppercase 26-character form
 * (one that parses and prints back the same).
 */
export function canonical(s: string): boolean {
  return /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(s);
}

/** A group name from `s`: lower case, letters, digits and `-`. */
function slug(s: string): string {
  const mapped = [...s]
    .map((c) => (/^[A-Za-z0-9]$/.test(c) ? c.toLowerCase() : "-"))
    .join("")
    .replace(/^-+|-+$/g, "");
  return mapped.slice(0, 24);
}

/**
 * Make the local replica groups of `link`'s share_in (`[{"id", "name",
 * "history"}]`), inside the caller's transaction; the link's maker (if
 * local) is seated. A replica keeps its owner group's history rule. A share
 * without its rule (an older owner) is taken as from_join.
 */
export function createReplicasTx(c: Database, link: Link): void {
  const shared = c
    .query<{ id: string; name: string | null; history: string }, [string]>(
      `SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.name') AS name,
               CASE json_extract(value, '$.history') WHEN 'all' THEN 'all' ELSE 'from_join' END AS history
             FROM json_each(?1) WHERE json_type(value, '$.id') = 'text'`,
    )
    .all(link.share_in);
  const maker = link.created_by;
  // A group id from the peer goes into URL paths: canonical ids only.
  for (const { id: gid, name, history } of shared.filter((s) => canonical(s.id))) {
    const gname = name ?? "";
    const known = c
      .query<{ e: number }, [string, string]>(
        "SELECT EXISTS (SELECT 1 FROM replica_groups WHERE owner_project_id=?1 AND group_id=?2) AS e",
      )
      .get(link.peer_project_id, gid);
    if (known?.e) {
      // A relink: the replica stays, now over the new link.
      c.query("UPDATE replica_groups SET link_id=?3 WHERE owner_project_id=?1 AND group_id=?2").run(
        link.peer_project_id,
        gid,
        link.id,
      );
      continue;
    }
    const alias = link.alias === "" ? link.peer_name : link.alias;
    const base = `${slug(alias)}-${slug(gname)}`;
    let local_name = base;
    const taken = c.query<{ e: number }, [string]>(
      "SELECT EXISTS (SELECT 1 FROM groups WHERE name=?1 COLLATE NOCASE) AS e",
    );
    for (let n = 2; taken.get(local_name)?.e; n++) local_name = `${base}-${n}`;
    const local = ulid();
    c.query(
      `INSERT INTO groups(id, name, history, pins, created_by, created_at)
             VALUES (?1, ?2, ?5, 'members', ?3, ?4)`,
    ).run(local, local_name, maker ?? "system", link.created_at, history);
    // The replica first: the maker's seat is then a join to it (and waits
    // for its fence if the group is from_join).
    c.query(`INSERT INTO replica_groups(${COLS}) VALUES (?1, ?2, ?3, ?4, 0, 0)`).run(
      link.peer_project_id,
      gid,
      link.id,
      local,
    );
    if (maker !== null) {
      c.query(
        `INSERT INTO group_members(group_id, principal_id, role, joined_at, joined_seq)
                 VALUES (?1, ?2, 'admin', ?3, (SELECT COALESCE(MAX(seq), 0) FROM events))`,
      ).run(local, maker, link.created_at);
    }
  }
}

/**
 * Make the replicas every ACTIVE link's share_in calls for and that are
 * missing (links made before replicas existed): idempotent, run when the
 * project is opened.
 */
export function repair(c: Database): void {
  immediate(c, (tx) => {
    for (const link of activeTx(tx)) {
      // The maker, if it is still an active local principal: an older
      // inviter-side link recorded none, its redeemed invite's issuer is.
      const maker = tx
        .query<{ id: string }, [string, string | null]>(
          `SELECT p.id AS id FROM principals p WHERE p.removed_at IS NULL AND p.${LOCAL}
                       AND p.id = COALESCE(?2, (SELECT created_by FROM link_invites WHERE link_id=?1))`,
        )
        .get(link.id, link.created_by);
      link.created_by = maker?.id ?? null;
      tx.query(
        "UPDATE links SET created_by=?2 WHERE id=?1 AND created_by IS NULL AND ?2 IS NOT NULL",
      ).run(link.id, link.created_by);
      createReplicasTx(tx, link);
      // A replica of this link made without its maker, never seated: the
      // maker takes its seat once.
      tx.query(
        `INSERT INTO group_members(group_id, principal_id, role, joined_at, joined_seq)
             SELECT r.local_group_id, ?2, 'admin', ?3, (SELECT COALESCE(MAX(seq), 0) FROM events)
             FROM replica_groups r WHERE r.link_id=?1 AND ?2 IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = r.local_group_id)`,
      ).run(link.id, link.created_by, link.created_at);
    }
  });
}

/** Whether local group `gid` is a replica (nobody posts into it locally). */
export function isReplicaTx(c: Database, gid: string): boolean {
  return c.query("SELECT 1 FROM replica_groups WHERE local_group_id=?1").get(gid) !== null;
}

const R_COLS = COLS.split(", ")
  .map((c) => `r.${c}`)
  .join(", ");

/** Replicas over ACTIVE links (what the puller follows); a malformed id from an older row is never followed. */
export function replicaGroups(db: ProjectDb): ReplicaGroup[] {
  return read(db, (c) =>
    c
      .query<ReplicaGroup, []>(
        `SELECT ${R_COLS} FROM replica_groups r JOIN links l ON l.id = r.link_id
                 WHERE l.state='active' ORDER BY r.owner_project_id, r.group_id`,
      )
      .all()
      .filter((r) => canonical(r.group_id) && canonical(r.owner_project_id)),
  );
}

/** The files (frozen metadata, JSON) a replica's copy `id` carried at its owner, if any; their content is not here. */
export function remoteFiles(db: ProjectDb, id: string): string | null {
  return read(
    db,
    (c) =>
      c
        .query<{ f: string | null }, [string]>("SELECT remote_files AS f FROM messages WHERE id=?1")
        .get(id)?.f ?? null,
  );
}

/** The replica shown by local group `localGid`, if it is one. */
export function replicaOf(db: ProjectDb, localGid: string): ReplicaGroup | null {
  return read(db, (c) =>
    c
      .query<ReplicaGroup, [string]>(`SELECT ${COLS} FROM replica_groups WHERE local_group_id=?1`)
      .get(localGid),
  );
}
