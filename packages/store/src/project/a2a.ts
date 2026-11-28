/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A2A peers (hitmeup-store project/a2a.rs): another agent system that
// reaches our agents over A2A. A peer is an `a2a` principal (no role), made
// by an accountable issuer (a person who is a project owner or admin), with
// a credential of its own (never a service token). An agent's owner exposes
// the agent to a peer. Every A2A call checks ALL of it again, in one read
// (a2aCaller): the credential is live, its issuer is still a member with the
// right to issue, the agent is still exposed to the peer by its current
// owner, and the agent is live. Accounts being enabled live in server.db:
// the caller gets their ids to check.

import type { Database } from "bun:sqlite";
import { ulid } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { parseList } from "./message-reads.ts";
import { audit, insertForeignTx, type Principal } from "./principals.ts";

/** A peer as listed. */
export interface A2aPeer {
  peer_id: string;
  label: string;
  issuer_id: string;
  created_at: number;
  revoked_at: number | null;
  /** The agents exposed to it now. */
  agents: string[];
}

/** A live A2A call's identity, for the gateway. */
export interface A2aCaller {
  peer_id: string;
  /** The accounts that must still be enabled (server.db): the issuer's and the exposing owner's. */
  issuer_account: string;
  owner_account: string;
}

/** Whether `who` may issue A2A credentials: an active person who is a project owner or admin. */
export function issuerOk(c: Database, who: string): boolean {
  return (
    c
      .query(
        `SELECT 1 FROM principals WHERE id=?1 AND kind='human' AND removed_at IS NULL
           AND role IN ('owner','admin')`,
      )
      .get(who) !== null
  );
}

const forbidden = () => new StoreError({ kind: "forbidden" });

/**
 * A new peer `label` issued by `issuer`, with credential `tokenHash`
 * (expiring at `expiresAt`, if given); the peer's principal id.
 */
export function createA2aPeer(
  db: ProjectDb,
  label: string,
  issuer: string,
  tokenHash: Uint8Array,
  expiresAt: number | null,
  now: number,
): string {
  return write(db, (c) =>
    immediate(c, (tx) => {
      if (!issuerOk(tx, issuer)) throw forbidden();
      if (tx.query("SELECT 1 FROM a2a_peers WHERE label=?1").get(label) !== null) {
        throw new StoreError({ kind: "name_taken" });
      }
      const peer: Principal = {
        id: ulid(),
        name: "",
        kind: "a2a",
        account_id: null,
        role: null,
        audit: false,
        about: label,
        created_at: now,
        paused_at: null,
        removed_at: null,
        roles: [],
      };
      insertForeignTx(tx, peer, null);
      tx.query(
        "INSERT INTO a2a_peers(peer_id, label, issuer_id, created_at) VALUES (?1,?2,?3,?4)",
      ).run(peer.id, label, issuer, now);
      tx.query(
        `INSERT INTO a2a_credentials(token_hash, peer_id, issuer_id, created_at, expires_at)
                 VALUES (?1,?2,?3,?4,?5)`,
      ).run(tokenHash, peer.id, issuer, now, expiresAt);
      audit(tx, issuer, "create_a2a_peer", peer.id, label, now);
      return peer.id;
    }),
  );
}

/** Revoke peer `peerId` (by `actor`, an owner or admin): its credentials and exposures end at once. Whether it was live. */
export function revokeA2aPeer(db: ProjectDb, peerId: string, actor: string, now: number): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      if (!issuerOk(tx, actor)) throw forbidden();
      const { changes } = tx
        .query("UPDATE a2a_peers SET revoked_at=?2 WHERE peer_id=?1 AND revoked_at IS NULL")
        .run(peerId, now);
      tx.query(
        "UPDATE a2a_credentials SET revoked_at=?2 WHERE peer_id=?1 AND revoked_at IS NULL",
      ).run(peerId, now);
      tx.query(
        "UPDATE a2a_exposures SET revoked_at=?2 WHERE peer_id=?1 AND revoked_at IS NULL",
      ).run(peerId, now);
      audit(tx, actor, "revoke_a2a_peer", peerId, "", now);
      return changes === 1;
    }),
  );
}

/** Expose `agentId` to live peer `peerId`, by `owner` (an active person who owns the agent now); exposing again renews it. */
export function exposeToA2a(
  db: ProjectDb,
  agentId: string,
  peerId: string,
  owner: string,
  now: number,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      const owns = tx
        .query(
          `SELECT 1 FROM ownership o JOIN principals op ON op.account_id = o.owner_account_id
                   JOIN principals a ON a.id = o.agent_id
                   WHERE o.agent_id=?1 AND o.until IS NULL AND op.id=?2 AND op.kind='human'
                     AND op.removed_at IS NULL AND a.removed_at IS NULL AND a.kind IN ('agent','service')`,
        )
        .get(agentId, owner);
      if (owns === null) throw forbidden();
      if (
        tx.query("SELECT 1 FROM a2a_peers WHERE peer_id=?1 AND revoked_at IS NULL").get(peerId) ===
        null
      ) {
        throw new StoreError({ kind: "not_found" });
      }
      tx.query(
        `INSERT INTO a2a_exposures(agent_id, peer_id, owner_id, created_at) VALUES (?1,?2,?3,?4)
                 ON CONFLICT(agent_id, peer_id) DO UPDATE SET owner_id=excluded.owner_id,
                   created_at=excluded.created_at, revoked_at=NULL`,
      ).run(agentId, peerId, owner, now);
      audit(tx, owner, "expose_to_a2a", agentId, peerId, now);
    }),
  );
}

/**
 * End `agentId`'s exposure to `peerId` (by `actor`: an active owner or
 * admin, or the person who owns the agent now, checked in this
 * transaction); whether it was on.
 */
export function unexposeFromA2a(
  db: ProjectDb,
  agentId: string,
  peerId: string,
  actor: string,
  now: number,
): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const owns =
        tx
          .query(
            `SELECT 1 FROM ownership o JOIN principals op ON op.account_id = o.owner_account_id
                   WHERE o.agent_id=?1 AND o.until IS NULL AND op.id=?2 AND op.kind='human'
                     AND op.removed_at IS NULL`,
          )
          .get(agentId, actor) !== null;
      if (!(owns || issuerOk(tx, actor))) throw forbidden();
      const { changes } = tx
        .query(
          "UPDATE a2a_exposures SET revoked_at=?3 WHERE agent_id=?1 AND peer_id=?2 AND revoked_at IS NULL",
        )
        .run(agentId, peerId, now);
      audit(tx, actor, "unexpose_from_a2a", agentId, peerId, now);
      return changes === 1;
    }),
  );
}

/** The peers, by label, with the agents exposed to each now. */
export function a2aPeers(db: ProjectDb): A2aPeer[] {
  return read(db, (c) =>
    c
      .query<Omit<A2aPeer, "agents"> & { agents: string }, []>(
        `SELECT p.peer_id AS peer_id, p.label AS label, p.issuer_id AS issuer_id, p.created_at AS created_at,
                   p.revoked_at AS revoked_at,
                   (SELECT json_group_array(agent_id) FROM a2a_exposures e
                     WHERE e.peer_id = p.peer_id AND e.revoked_at IS NULL) AS agents
                 FROM a2a_peers p ORDER BY p.label`,
      )
      .all()
      .map((r) => ({ ...r, agents: parseList(r.agents) })),
  );
}

/**
 * The peer whose credential is `tokenHash`, calling exposed agent `agentId`
 * now: every condition of a live call holds. Null otherwise: the caller
 * answers as for a wrong credential.
 */
export function a2aCaller(
  db: ProjectDb,
  tokenHash: Uint8Array,
  agentId: string,
  now: number,
): A2aCaller | null {
  return read(db, (c) =>
    c
      .query<A2aCaller, [Uint8Array, string, number]>(
        `SELECT cr.peer_id AS peer_id, iss.account_id AS issuer_account, own.account_id AS owner_account
                 FROM a2a_credentials cr
                   JOIN a2a_peers peer ON peer.peer_id = cr.peer_id AND peer.revoked_at IS NULL
                   JOIN principals pp ON pp.id = cr.peer_id AND pp.kind = 'a2a' AND pp.removed_at IS NULL
                   JOIN principals iss ON iss.id = cr.issuer_id AND iss.kind = 'human' AND iss.removed_at IS NULL
                     AND iss.role IN ('owner','admin')
                   JOIN a2a_exposures e ON e.peer_id = cr.peer_id AND e.agent_id = ?2 AND e.revoked_at IS NULL
                   JOIN principals own ON own.id = e.owner_id AND own.removed_at IS NULL
                   JOIN ownership o ON o.agent_id = e.agent_id AND o.until IS NULL
                     AND o.owner_account_id = own.account_id
                   JOIN principals ag ON ag.id = e.agent_id AND ag.removed_at IS NULL AND ag.paused_at IS NULL
                 WHERE cr.token_hash = ?1 AND cr.revoked_at IS NULL AND (cr.expires_at IS NULL OR cr.expires_at > ?3)`,
      )
      .get(tokenHash, agentId, now),
  );
}
