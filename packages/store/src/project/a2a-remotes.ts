/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Remote A2A agents (hitmeup-store project/a2a_remotes.rs): an owner or
// admin registers one by name; it is an `a2a` principal (no role) that
// members DM like anyone (`dm:@name`), with its JSON-RPC endpoint, its
// card's URL and an optional bearer token for it (kept here, never shown).
// Revoking it stops every send to it.

import { ulid } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { issuerOk } from "./a2a.ts";
import type { ProjectDb } from "./index.ts";
import { parseList } from "./message-reads.ts";
import { audit } from "./principals.ts";

/** A remote A2A agent as kept. */
export interface A2aRemote {
  id: string;
  name: string;
  endpoint: string;
  card_url: string;
  token: string | null;
  created_by: string;
  created_at: number;
  revoked_at: number | null;
}

/** Where a remote agent answers. */
export interface RemoteEndpoint {
  endpoint: string;
  card_url: string;
}

const COLS =
  "p.id AS id, p.name AS name, r.endpoint AS endpoint, r.card_url AS card_url, r.token AS token, r.created_by AS created_by, r.created_at AS created_at, r.revoked_at AS revoked_at";

/**
 * Register remote agent `name` at `at.endpoint` (its card at
 * `at.card_url`), with `token` for it, by `by` (an active owner or admin);
 * its id.
 */
export function createA2aRemote(
  db: ProjectDb,
  name: string,
  at: RemoteEndpoint,
  token: string | null,
  about: string | null,
  by: string,
  now: number,
): string {
  return write(db, (c) =>
    immediate(c, (tx) => {
      if (!issuerOk(tx, by)) throw new StoreError({ kind: "forbidden" });
      if (tx.query("SELECT 1 FROM principals WHERE name=?1").get(name) !== null) {
        throw new StoreError({ kind: "name_taken" });
      }
      const id = ulid();
      tx.query(
        `INSERT INTO principals(id, name, kind, account_id, role, audit, about, created_at)
                 VALUES (?1, ?2, 'a2a', NULL, NULL, 0, ?3, ?4)`,
      ).run(id, name, about, now);
      tx.query(
        `INSERT INTO a2a_remotes(principal_id, endpoint, card_url, token, created_by, created_at)
                 VALUES (?1,?2,?3,?4,?5,?6)`,
      ).run(id, at.endpoint, at.card_url, token, by, now);
      audit(tx, by, "create_a2a_remote", id, name, now);
      return id;
    }),
  );
}

/** Revoke remote agent `id` (by `by`, an active owner or admin): nothing more is sent to it. Whether it was live. */
export function revokeA2aRemote(db: ProjectDb, id: string, by: string, now: number): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      if (!issuerOk(tx, by)) throw new StoreError({ kind: "forbidden" });
      const { changes } = tx
        .query("UPDATE a2a_remotes SET revoked_at=?2 WHERE principal_id=?1 AND revoked_at IS NULL")
        .run(id, now);
      // What waits for it ends: it would never go. Its senders are told,
      // through the notice kept with that end.
      tx.query(
        `UPDATE a2a_outbox SET state='failed', last_error='the remote agent was revoked',
                   notice='A2A: the request failed: the remote agent was revoked', next_attempt_at=?2, updated_at=?2
                 WHERE remote_id=?1 AND state IN ('queued','accepted')`,
      ).run(id, now);
      audit(tx, by, "revoke_a2a_remote", id, "", now);
      return changes === 1;
    }),
  );
}

/** Every remote agent, by name. */
export function a2aRemotes(db: ProjectDb): A2aRemote[] {
  return read(db, (c) =>
    c
      .query<A2aRemote, []>(
        `SELECT ${COLS} FROM a2a_remotes r JOIN principals p ON p.id = r.principal_id ORDER BY p.name`,
      )
      .all(),
  );
}

/** Remote agent `key` (by id or name, any case). */
export function a2aRemote(db: ProjectDb, key: string): A2aRemote | null {
  return read(db, (c) =>
    c
      .query<A2aRemote, [string]>(
        `SELECT ${COLS} FROM a2a_remotes r JOIN principals p ON p.id = r.principal_id
                     WHERE p.id = upper(?1) OR p.name = ?1 COLLATE NOCASE`,
      )
      .get(key),
  );
}

/** The remote agent among DM `thread`'s members, if any (a DM kept by another project tags its key: parsed, not read as JSON). */
export function a2aRemoteOfDm(db: ProjectDb, thread: string): string | null {
  return read(db, (c) => {
    const key = c
      .query<{ p: string }, [string]>("SELECT participants AS p FROM dm_threads WHERE id=?1")
      .get(thread);
    const remote = c.query("SELECT 1 FROM a2a_remotes WHERE principal_id=?1");
    return parseList(key?.p ?? "[]").find((id) => remote.get(id) !== null) ?? null;
  });
}
