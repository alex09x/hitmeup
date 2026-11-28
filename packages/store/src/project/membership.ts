/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Joining and leaving a project (hitmeup-store project/membership.rs):
// invites (single use), accepting one (a new principal, or the same one
// back: ids are lifetime), and removing a member.
//
// Removal ends access at once, in one transaction: the principal is marked
// removed, its group memberships close, its active deliveries retire
// (`access_revoked`: history only), its agent sessions end, and a person's
// agents pause. A person who comes back keeps the same id, gets the invite's
// role and a new join boundary, and no group seats: those are granted again.

import type { Database } from "bun:sqlite";
import { ulid } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { Hash } from "../index.ts";
import { lookup, type Once, type OpRecord, type Replay, record } from "../ops.ts";
import { immediate } from "../tx.ts";
import { endSessions } from "./agents.ts";
import { retireOwnedGroupDeliveries } from "./deliveries.ts";
import { syncAllTx } from "./group-directory.ts";
import type { ProjectDb } from "./index.ts";
import { audit, insertPrincipalTx, LOCAL, type Principal, principal } from "./principals.ts";

function logEnd(c: Database): number {
  return c.query<{ s: number }, []>("SELECT COALESCE(MAX(seq), 0) AS s FROM events").get()?.s ?? 0;
}

/**
 * An active LOCAL principal's role, kind and account: a remote or A2A
 * principal is no member, so it is not found here.
 */
function roleOf(
  c: Database,
  id: string,
): { role: string; kind: string; account_id: string | null } | null {
  return c
    .query<{ role: string; kind: string; account_id: string | null }, [string]>(
      `SELECT role, kind, account_id FROM principals WHERE id=?1 AND removed_at IS NULL AND ${LOCAL}`,
    )
    .get(id);
}

/** Project roles by rank: an invite never grants more than its issuer has. */
export function rank(role: string): number {
  return ({ owner: 3, admin: 2, member: 1 } as Record<string, number>)[role] ?? 0;
}

/**
 * Whether an invite's issuer still may grant `role`: an active person with
 * a role at least as high, NOW (not when the invite was made).
 */
export function issuerMayGrant(c: Database, issuer: string, role: string): boolean {
  const r = roleOf(c, issuer);
  return r !== null && r.kind === "human" && rank(r.role) >= rank(role);
}

/**
 * Store an invite (only its hash). The issuer's CURRENT role is checked in
 * the same transaction: `forbidden` when `role` is above it (or the issuer
 * isn't an active person).
 */
export function createInvite(
  db: ProjectDb,
  tokenHash: Hash,
  role: string,
  createdBy: string,
  expiresAt: number,
  now: number,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      if (rank(role) === 0 || !issuerMayGrant(tx, createdBy, role)) {
        throw new StoreError({ kind: "forbidden" });
      }
      tx.query(
        "INSERT INTO invites(token_hash, role, created_by, expires_at) VALUES (?1,?2,?3,?4)",
      ).run(tokenHash, role, createdBy, expiresAt);
      audit(tx, createdBy, "create_invite", role, "", now);
    }),
  );
}

interface InviteRow {
  role: string;
  expires_at: number;
  used_at: number | null;
  created_by: string;
  used_by: string | null;
}

const invite = (c: Database, tokenHash: Hash) =>
  c
    .query<InviteRow, [Hash]>(
      "SELECT role, expires_at, used_at, created_by, used_by FROM invites WHERE token_hash=?1",
    )
    .get(tokenHash);

/**
 * Whether an invite could be accepted now (exists, unused, unexpired, its
 * issuer still may grant its role): for the sign-up page. Its role.
 */
export function checkInvite(db: ProjectDb, tokenHash: Hash, now: number): string {
  return read(db, (c) => {
    const i = invite(c, tokenHash);
    if (i === null) throw new StoreError({ kind: "not_found" });
    if (i.used_at !== null) throw new StoreError({ kind: "invite_used" });
    if (i.expires_at <= now || !issuerMayGrant(c, i.created_by, i.role)) {
      throw new StoreError({ kind: "invite_expired" });
    }
    return i.role;
  });
}

/**
 * Accept an invite for `accountId`. A person removed earlier comes back as
 * the same principal (no audit right, no functional roles); a new one is
 * named `name`. The invite is consumed in the same transaction; a refusal
 * leaves it unused. A removed or demoted issuer's invites stop working
 * (`invite_expired`). Accepting again with the same account after success
 * returns the same principal (a retry).
 */
export function acceptInvite(
  db: ProjectDb,
  tokenHash: Hash,
  accountId: string,
  name: string,
  now: number,
): Principal {
  return acceptInviteAs(db, tokenHash, accountId, name, now, false);
}

/**
 * A sign-up's join, before its account exists: like acceptInvite (the
 * invite is consumed now), but the new principal is PROVISIONAL, not yet a
 * member: it is made removed until activateSignupJoin.
 */
export function reserveSignupJoin(
  db: ProjectDb,
  tokenHash: Hash,
  accountId: string,
  name: string,
  now: number,
): Principal {
  return acceptInviteAs(db, tokenHash, accountId, name, now, true);
}

/** The account that issued an invite (its creator's), if any. */
export function inviteIssuerAccount(db: ProjectDb, tokenHash: Hash): string | null {
  return read(
    db,
    (c) =>
      c
        .query<{ a: string | null }, [Hash]>(
          `SELECT p.account_id AS a FROM invites i JOIN principals p ON p.id = i.created_by
                 WHERE i.token_hash=?1`,
        )
        .get(tokenHash)?.a ?? null,
  );
}

/** Provisional sign-up joins: principal id and account id. */
export function provisionalJoins(db: ProjectDb): { id: string; account_id: string }[] {
  return read(db, (c) =>
    c
      .query<{ id: string; account_id: string }, []>(
        "SELECT id, account_id FROM principals WHERE provisional=1 AND account_id IS NOT NULL",
      )
      .all(),
  );
}

/** Make a provisional sign-up join a member (its account now exists). */
export function activateSignupJoin(db: ProjectDb, principalId: string): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      tx.query(
        `UPDATE principals SET removed_at=NULL, provisional=0, joined_seq=?2
                 WHERE id=?1 AND provisional=1`,
      ).run(principalId, logEnd(tx));
    }),
  );
}

function acceptInviteAs(
  db: ProjectDb,
  tokenHash: Hash,
  accountId: string,
  name: string,
  now: number,
  provisional: boolean,
): Principal {
  const id = write(db, (c) =>
    immediate(c, (tx): string => {
      const i = invite(tx, tokenHash);
      if (i === null) throw new StoreError({ kind: "not_found" });
      const old = tx
        .query<{ id: string; removed_at: number | null; provisional: number }, [string]>(
          "SELECT id, removed_at, provisional=1 AS provisional FROM principals WHERE account_id=?1",
        )
        .get(accountId);
      if (i.used_at !== null) {
        if (old !== null && i.used_by === old.id) {
          if (old.removed_at === null) return old.id;
          // This account's own provisional join, its account now existing:
          // a retry finishes it.
          if (old.provisional === 1 && !provisional) {
            tx.query(
              "UPDATE principals SET removed_at=NULL, provisional=0, joined_seq=?2 WHERE id=?1",
            ).run(old.id, logEnd(tx));
            return old.id;
          }
        }
        throw new StoreError({ kind: "invite_used" });
      }
      if (i.expires_at <= now || !issuerMayGrant(tx, i.created_by, i.role)) {
        throw new StoreError({ kind: "invite_expired" });
      }
      let joined: string;
      if (old !== null) {
        if (old.removed_at === null) throw new StoreError({ kind: "already_member" });
        tx.query(
          "UPDATE principals SET removed_at=NULL, paused_at=NULL, audit=0, role=?2, joined_seq=?3 WHERE id=?1",
        ).run(old.id, i.role, logEnd(tx));
        tx.query("DELETE FROM functional_roles WHERE principal_id=?1").run(old.id);
        joined = old.id;
      } else {
        if (tx.query("SELECT 1 FROM principals WHERE name=?1").get(name) !== null) {
          throw new StoreError({ kind: "name_taken" });
        }
        const p: Principal = {
          id: ulid(),
          name,
          kind: "human",
          account_id: accountId,
          role: i.role,
          audit: false,
          about: null,
          created_at: now,
          paused_at: null,
          removed_at: provisional ? now : null,
          roles: [],
        };
        insertPrincipalTx(tx, p);
        if (provisional) tx.query("UPDATE principals SET provisional=1 WHERE id=?1").run(p.id);
        joined = p.id;
      }
      tx.query("UPDATE invites SET used_by=?2, used_at=?3 WHERE token_hash=?1").run(
        tokenHash,
        joined,
        now,
      );
      audit(tx, joined, "accept_invite", i.role, "", now);
      return joined;
    }),
  );
  const p = principal(db, id);
  if (p === null) throw new StoreError({ kind: "not_found" });
  return p;
}

/**
 * Undo a provisional sign-up join whose account could not be created (true
 * if it did): the invite is unused again and the principal is gone. An
 * activated join is never touched.
 */
export function undoSignupJoin(db: ProjectDb, principalId: string, now: number): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const provisional =
        tx.query("SELECT 1 FROM principals WHERE id=?1 AND provisional=1").get(principalId) !==
        null;
      if (provisional) {
        tx.query("UPDATE invites SET used_by=NULL, used_at=NULL WHERE used_by=?1").run(principalId);
        tx.query("DELETE FROM principals WHERE id=?1").run(principalId);
        audit(tx, principalId, "undo_signup_join", "", "", now);
      }
      return provisional;
    }),
  );
}

const RETIRE = `UPDATE deliveries SET retired_at=?2, retired_reason='access_revoked', updated_at=?2
                 WHERE recipient_id=?1 AND retired_at IS NULL AND state IN ('pending','delivered','read')`;

/**
 * Remove a member (a person, an agent or a service), checked against the
 * actor's CURRENT role: owners and admins remove; only an owner removes an
 * owner; the last owner stays. Guarded by an `Idempotency-Key` record when
 * `op` is given.
 */
export function removeMemberOnce(
  db: ProjectDb,
  actorId: string,
  targetId: string,
  now: number,
  op: OpRecord | null = null,
): Once<null> {
  return write(db, (c) =>
    immediate(c, (tx): Once<null> => {
      if (op !== null) {
        const replayed = lookup(tx, op, now);
        if (replayed !== null) return { replayed };
      }
      const actor = roleOf(tx, actorId);
      if (actor === null || (actor.role !== "owner" && actor.role !== "admin")) {
        throw new StoreError({ kind: "forbidden" });
      }
      const target = roleOf(tx, targetId);
      if (target === null) throw new StoreError({ kind: "not_found" });
      if (target.role === "owner") {
        if (actor.role !== "owner") throw new StoreError({ kind: "forbidden" });
        const owners =
          tx
            .query<{ n: number }, []>(
              "SELECT COUNT(*) AS n FROM principals WHERE role='owner' AND removed_at IS NULL",
            )
            .get()?.n ?? 0;
        if (owners <= 1) throw new StoreError({ kind: "last_owner" });
      }
      // The owner's group seats end: so does what their agents read there.
      const groups = tx
        .query<{ g: string }, [string]>(
          "SELECT group_id AS g FROM group_members WHERE principal_id=?1 AND left_at IS NULL",
        )
        .all(targetId)
        .map((r) => r.g);
      for (const g of groups) retireOwnedGroupDeliveries(tx, g, targetId, now);
      // Removal ends every grant: the audit right too, and the unused
      // invites this member issued.
      tx.query("UPDATE principals SET removed_at=?2, audit=0 WHERE id=?1").run(targetId, now);
      tx.query(
        "UPDATE invites SET expires_at=MIN(expires_at, ?2) WHERE created_by=?1 AND used_at IS NULL",
      ).run(targetId, now);
      tx.query("UPDATE group_members SET left_at=?2 WHERE principal_id=?1 AND left_at IS NULL").run(
        targetId,
        now,
      );
      // The shared groups among them name it no more: logged now.
      syncAllTx(tx, groups, now);
      tx.query(RETIRE).run(targetId, now);
      if (target.kind === "human") {
        // Their agents pause; their sessions end now.
        const agents = tx
          .query<{ a: string }, [string | null]>(
            "SELECT agent_id AS a FROM ownership WHERE owner_account_id=?1 AND until IS NULL",
          )
          .all(target.account_id)
          .map((r) => r.a);
        for (const a of agents) {
          tx.query("UPDATE principals SET paused_at=COALESCE(paused_at, ?2) WHERE id=?1").run(
            a,
            now,
          );
          endSessions(tx, a, null, now);
          // What they were asked lived on their owner's rights: history
          // only, even if the owner comes back.
          tx.query(RETIRE).run(a, now);
        }
      } else {
        endSessions(tx, targetId, null, now);
      }
      audit(tx, actorId, "remove_member", targetId, target.kind, now);
      if (op !== null) record(tx, op);
      return { done: null };
    }),
  );
}

/** removeMemberOnce without a key; the removed principal (for the server's index). */
export function removeMember(
  db: ProjectDb,
  actorId: string,
  targetId: string,
  now: number,
): Principal {
  removeMemberOnce(db, actorId, targetId, now);
  const p = principal(db, targetId);
  if (p === null) throw new StoreError({ kind: "not_found" });
  return p;
}

/**
 * The stored reply of a live `Idempotency-Key` record, if any (to answer a
 * retry before resolving what it names, which may be gone by now).
 */
export function replayed(db: ProjectDb, op: OpRecord, now: number): Replay | null {
  return read(db, (c) => lookup(c, op, now));
}
