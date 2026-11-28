/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Proposals (hitmeup-store project/proposals.rs): a member's post into a
// replica goes to the group's owner, which logs it as the message. Here, the
// replica side: the proposal is kept with the exact request sent (its
// `op_id` is the owner's idempotency key, so a retry after a lost answer
// never posts twice) and the digest of what it says (`intent`), queued until
// the owner's signed answer accepts or refuses it. Its accepted message
// comes back through the log like any other, its sender this project's
// member only when it matches the proposal.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { lookup, type OpRecord, type Replay, record } from "../ops.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { takeTx } from "./leases.ts";

/** A proposal as kept. */
export interface Proposal {
  op_id: string;
  owner_project_id: string;
  /** The owner's group id (or, for `dm`, the thread there). */
  group_id: string;
  link_id: string;
  /** The local member who posted. */
  sender_id: string;
  /** The request JSON, exactly as sent (its body erased once the owner erases the message). */
  request: string;
  /** `queued`, `accepted`, `refused` or `unknown` (sent, but no signed answer came). */
  status: string;
  message_id: string | null;
  owner_gseq: number | null;
  reason: string | null;
  attempts: number;
  created_at: number;
  /** `group` (into a replica) or `dm` (into a DM kept by the other project). */
  chat: string;
  /** Why the last attempt failed, while it is retried. */
  last_error: string | null;
  /** When it first went out (null: never sent). */
  sent_at: number | null;
}

/** What queuing a post gave: a new proposal, or the reply of the same request queued before. */
export type Queued = { new: Proposal } | { replayed: Replay };

/**
 * Who posts, and what the queuing transaction must check as for a local
 * send: an agent session's reply takes the parent's delivery (refused while
 * another session holds it), and a non-human sender's rate counts its
 * messages and proposals of the last 10 minutes.
 */
export interface Origin {
  sender: string;
  session: string | null;
  reply_to: string | null;
  /** The sender's limit per 10 minutes (null for people). */
  rate: number | null;
}

/** What the owner answered: logged as `message_id` at `gseq`, or refused and why. */
export type Outcome = { accepted: { message_id: string; gseq: number } } | { refused: string };

export const COLS = `op_id, owner_project_id, group_id, link_id, sender_id, request, status, message_id,
                    owner_gseq, reason, attempts, created_at, chat, last_error, sent_at`;

const byOp = (c: Database, opId: string) =>
  c.query<Proposal, [string]>(`SELECT ${COLS} FROM fed_proposals WHERE op_id=?1`).get(opId);

/** The window of a sender's rate: 10 minutes (messages.rs RATE_WINDOW_MS). */
export const RATE_WINDOW_MS = 10 * 60 * 1000;

/**
 * Refuse a post by `sender` past `max` in the rate window: its messages
 * here (not the copies of its own proposals) and its proposals count. One
 * action on the board counts once: its further lines (an event whose
 * selectors say `more`) are not counted.
 */
export function rateTx(c: Database, sender: string, max: number, now: number): void {
  const since = now - RATE_WINDOW_MS;
  const r = c
    .query<{ n: number; oldest: number | null }, [string, number]>(
      `SELECT COUNT(*) AS n, MIN(at) AS oldest FROM (
           SELECT created_at AS at FROM messages WHERE sender_id=?1 AND created_at>?2
             AND id NOT IN (SELECT message_id FROM fed_proposals WHERE message_id IS NOT NULL)
             AND CASE WHEN kind='event' AND json_valid(selectors)
                      THEN json_extract(selectors, '$.more') IS NULL ELSE 1 END
           UNION ALL
           SELECT created_at FROM fed_proposals WHERE sender_id=?1 AND created_at>?2)`,
    )
    .get(sender, since);
  if ((r?.n ?? 0) >= max) {
    const retry = r?.oldest == null ? RATE_WINDOW_MS : r.oldest + RATE_WINDOW_MS - now;
    throw new StoreError({ kind: "rate_limited", retry_after_ms: Math.max(retry, 1) });
  }
}

/**
 * The digest of what a post says: its kind, priority, parent and body (hex
 * SHA-256 of a canonical form). The owner's copy must say the same.
 */
export function intent(
  kind: string,
  priority: string,
  replyTo: string | null,
  body: string,
): string {
  const canonical = `${kind}\n${priority}\n${replyTo ?? ""}\n${body}`;
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** A JSON value read as text, as rusqlite's `Option<String>` reads it. */
function text(v: unknown, what: string): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  throw new StoreError({ kind: "sqlite", message: `Invalid column type at ${what}` });
}

/**
 * The intent of the post in JSON `json` at `path` (`$` for a request,
 * `$.message` for a copy), with the defaults the owner applies.
 */
export function intentAt(c: Database, json: string, path: string): string {
  const valid = c.query<{ v: number }, [string]>("SELECT json_valid(?1) AS v").get(json);
  if (!valid?.v) throw new StoreError({ kind: "invalid", message: "a post that is not JSON" });
  const r = c
    .query<{ kind: unknown; priority: unknown; reply_to: unknown; body: unknown }, [string]>(
      `SELECT json_extract(?1, '${path}.kind') AS kind, json_extract(?1, '${path}.priority') AS priority,
                   json_extract(?1, '${path}.reply_to') AS reply_to, json_extract(?1, '${path}.body') AS body`,
    )
    .get(json);
  return intent(
    text(r?.kind, "kind") ?? "text",
    text(r?.priority, "priority") ?? "normal",
    text(r?.reply_to, "reply_to"),
    text(r?.body, "body") ?? "",
  );
}

/**
 * Give proposals from before intents were kept (v38) their intent, from the
 * request they still hold (a request whose text is gone stays without one:
 * a full copy of it is then refused). proposal_proof.rs.
 */
export function backfillIntentsTx(c: Database): void {
  const rows = c
    .query<{ op_id: string; request: string }, []>(
      `SELECT op_id, request FROM fed_proposals
             WHERE intent IS NULL AND json_valid(request) AND json_type(request, '$.body') = 'text'`,
    )
    .all();
  for (const { op_id, request } of rows) {
    c.query("UPDATE fed_proposals SET intent=?2 WHERE op_id=?1").run(
      op_id,
      intentAt(c, request, "$"),
    );
  }
}

/**
 * Queue `origin.sender`'s post `request` into local replica group `localGid`
 * as proposal `opId`, over the replica's link (which must be active); with
 * an `Idempotency-Key` record `op`, it is looked up and its reply (`render`)
 * kept in the SAME transaction (a concurrent retry replays).
 */
export function propose(
  db: ProjectDb,
  opId: string,
  localGid: string,
  origin: Origin,
  request: string,
  now: number,
  op: OpRecord | null,
  render: (p: Proposal) => string,
): Queued {
  const r = read(db, (c) =>
    c
      .query<{ owner: string; gid: string; link: string }, [string]>(
        `SELECT r.owner_project_id AS owner, r.group_id AS gid, r.link_id AS link FROM replica_groups r
                 JOIN links l ON l.id = r.link_id WHERE r.local_group_id=?1 AND l.state='active'`,
      )
      .get(localGid),
  );
  if (r === null) throw new StoreError({ kind: "not_found" });
  return queueProposal(
    db,
    { opId, owner: r.owner, target: r.gid, link: r.link, chat: "group" },
    origin,
    request,
    now,
    op,
    render,
  );
}

/** Where a proposal goes: `owner`'s `target` (a group, or a DM thread) over `link`. */
export interface ProposalTo {
  opId: string;
  owner: string;
  target: string;
  link: string;
  chat: "group" | "dm";
}

/** Queue proposal `to.opId` over link `to.link` (it must be active, in the transaction). */
export function queueProposal(
  db: ProjectDb,
  to: ProposalTo,
  origin: Origin,
  request: string,
  now: number,
  op: OpRecord | null,
  render: (p: Proposal) => string,
): Queued {
  return write(db, (c) =>
    immediate(c, (tx): Queued => {
      if (op !== null) {
        const replayed = lookup(tx, op, now);
        if (replayed !== null) return { replayed };
      }
      if (origin.rate !== null) rateTx(tx, origin.sender, origin.rate, now);
      // A reply from an agent session takes the parent's delivery here, as a
      // local send does (a refused proposal takes nothing).
      if (origin.session !== null && origin.reply_to !== null) {
        takeTx(tx, origin.reply_to, origin.sender, origin.session, now);
      }
      const digest = intentAt(tx, request, "$");
      if (tx.query("SELECT 1 FROM links WHERE id=?1 AND state='active'").get(to.link) === null) {
        throw new StoreError({ kind: "not_found" });
      }
      tx.query(
        `INSERT INTO fed_proposals(op_id, owner_project_id, group_id, link_id, sender_id, request,
                   status, created_at, updated_at, chat, intent)
                 VALUES (?1,?2,?3,?4,?5,?6,'queued',?7,?7,?8,?9)`,
      ).run(to.opId, to.owner, to.target, to.link, origin.sender, request, now, to.chat, digest);
      const p = byOp(tx, to.opId);
      if (p === null) throw new StoreError({ kind: "not_found" });
      if (op !== null) record(tx, { ...op, response: render(p) });
      return { new: p };
    }),
  );
}

/** A proposal by its op id. */
export function proposal(db: ProjectDb, opId: string): Proposal | null {
  return read(db, (c) => byOp(c, opId));
}

/**
 * The local chat proposal `p` posts into: the replica group, or the local DM
 * thread; null if it is gone.
 */
export function proposalChat(db: ProjectDb, p: Proposal): { kind: string; id: string } | null {
  const sql =
    p.chat === "group"
      ? "SELECT local_group_id AS id FROM replica_groups WHERE owner_project_id=?1 AND group_id=?2"
      : "SELECT thread_id AS id FROM fed_dms WHERE authority_project_id=?1 AND authority_thread_id=?2";
  const local = read(db, (c) =>
    c.query<{ id: string }, [string, string]>(sql).get(p.owner_project_id, p.group_id),
  );
  return local === null ? null : { kind: p.chat, id: local.id };
}

/** The local principal for the peer's member `remoteId` of project `peer`, if known here. */
export function remotePrincipal(db: ProjectDb, peer: string, remoteId: string): string | null {
  return read(
    db,
    (c) =>
      c
        .query<{ id: string }, [string, string]>(
          "SELECT id FROM principals WHERE kind='remote' AND remote_project_id=?1 AND remote_principal_id=?2",
        )
        .get(peer, remoteId)?.id ?? null,
  );
}

/** The gseq of message `id`'s creation in its shared group's log. */
export function creationGseq(db: ProjectDb, id: string): number | null {
  return read(
    db,
    (c) =>
      c
        .query<{ gseq: number }, [string]>(
          "SELECT gseq FROM group_events WHERE message_id=?1 AND kind='message.created'",
        )
        .get(id)?.gseq ?? null,
  );
}
