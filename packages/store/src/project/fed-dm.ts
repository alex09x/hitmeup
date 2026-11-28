/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// DMs across a link (hitmeup-store project/fed_dm.rs), between one member of
// each project, allowed only when both sides allow DMs. Each side has a
// local DM thread tied to the peer (`fed_dms`). The project that OPENED it
// is the conversation's authority for its lifetime: its thread holds the
// messages; every creation and deletion there is queued (in the same
// transaction) for the peer, whose copies arrive pushed and signed
// (fed-dm-copy.ts). The peer's member posts by submitting to the authority
// (a proposal into the DM), never into its own copy.

import type { Database } from "bun:sqlite";
import { ulid } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { OpRecord } from "../ops.ts";
import { immediate } from "../tx.ts";
import { dmMembersTx } from "./chat-list.ts";
import type { ProjectDb } from "./index.ts";
import { dmThreadTx, jsonList } from "./message-reads.ts";
import { insertForeignTx, type Principal } from "./principals.ts";
import { type Origin, type Proposal, type Queued, queueProposal } from "./proposals.ts";

/** A DM across a link, as this project keeps it. */
export interface FedDm {
  /** The local DM thread. */
  thread_id: string;
  link_id: string;
  peer_project_id: string;
  /** Who keeps the conversation, and its thread id there. */
  authority_project_id: string;
  authority_thread_id: string;
  /** This project's member in it. */
  local_member: string;
  /** The other member (a remote principal here). */
  remote_member: string;
  /** The other member's name in its project. */
  remote_name: string;
}

const COLS = `thread_id, link_id, peer_project_id, authority_project_id, authority_thread_id,
                    local_member, remote_member, remote_name`;

const me = (c: Database) =>
  c.query<{ v: string }, []>("SELECT value AS v FROM meta WHERE key='project_id'").get()?.v ?? "";

/** The remote principal for (`project`, `id`), made if new, inside the caller's transaction. */
export function remoteTx(c: Database, project: string, id: string, now: number): string {
  const found = c
    .query<{ id: string }, [string, string]>(
      "SELECT id FROM principals WHERE kind='remote' AND remote_project_id=?1 AND remote_principal_id=?2",
    )
    .get(project, id);
  if (found !== null) return found.id;
  const p: Principal = {
    id: ulid(),
    name: "",
    kind: "remote",
    account_id: null,
    role: null,
    audit: false,
    about: null,
    created_at: now,
    paused_at: null,
    removed_at: null,
    roles: [],
  };
  insertForeignTx(c, p, [project, id]);
  return p.id;
}

/**
 * The local thread of the DM between `members` kept by another project
 * (`tag`: its authority and thread), created if needed: its own thread,
 * apart from any DM the same two have that this project keeps.
 */
function taggedThreadTx(c: Database, members: readonly string[], tag: string, now: number): string {
  const ids = [...new Set(members)].sort();
  const key = `${jsonList(ids)}#${tag}`;
  const found = c
    .query<{ id: string }, [string]>("SELECT id FROM dm_threads WHERE participants=?1")
    .get(key);
  if (found !== null) return found.id;
  const id = ulid();
  c.query("INSERT INTO dm_threads(id, participants, created_at) VALUES (?1,?2,?3)").run(
    id,
    key,
    now,
  );
  dmMembersTx(c, id, ids);
  return id;
}

/** The DM events queued for the peer, and their outbox kind. */
const QUEUED = new Map([
  ["message.created", "created"],
  ["message.deleted", "deleted"],
]);

/**
 * Called by the event log for a DM's events: at the authority, a creation or
 * deletion in a DM across a link is queued for the peer, in the same
 * transaction. A DM with no link (fed_dms row) queues nothing.
 */
export function onDmEvent(
  c: Database,
  thread: string,
  kind: string,
  messageId: string,
  at: number,
): void {
  const what = QUEUED.get(kind);
  if (what === undefined) return;
  c.query(
    `INSERT OR IGNORE INTO fed_dm_outbox(thread_id, message_id, kind, created_at, link_id)
         SELECT thread_id, ?2, ?3, ?4, link_id FROM fed_dms
         WHERE thread_id=?1 AND authority_project_id = (SELECT value FROM meta WHERE key='project_id')`,
  ).run(thread, messageId, what, at);
}

/** A DM across a link by its local thread. */
export function fedDm(db: ProjectDb, threadId: string): FedDm | null {
  return read(db, (c) =>
    c.query<FedDm, [string]>(`SELECT ${COLS} FROM fed_dms WHERE thread_id=?1`).get(threadId),
  );
}

/** A DM by its authority's thread (the peer's view of it). */
export function fedDmOf(db: ProjectDb, authority: string, authorityThread: string): FedDm | null {
  return read(db, (c) =>
    c
      .query<FedDm, [string, string]>(
        `SELECT ${COLS} FROM fed_dms WHERE authority_project_id=?1 AND authority_thread_id=?2`,
      )
      .get(authority, authorityThread),
  );
}

/** The DM `localMember` has over link `linkId` with the peer member named `remoteName`, if one was opened. */
export function fedDmWith(
  db: ProjectDb,
  linkId: string,
  localMember: string,
  remoteName: string,
): FedDm | null {
  return read(db, (c) =>
    c
      .query<FedDm, [string, string, string]>(
        `SELECT ${COLS} FROM fed_dms WHERE link_id=?1 AND local_member=?2 AND remote_name=?3 COLLATE NOCASE`,
      )
      .get(linkId, localMember, remoteName),
  );
}

/** The peer's member in a DM: its id there and its name. */
export interface RemoteMember {
  id: string;
  name: string;
}

/**
 * Record a DM between `localMember` and the peer's member over the active
 * link `linkId` that allows DMs (else `forbidden`). `authority`: null when
 * this project opens it (it keeps the conversation), else the opener's
 * project and thread. The same DM again is the same record. A DM the peer
 * keeps has its OWN local thread (tagged by its authority): when both sides
 * open one at once, they are two conversations, each kept by its opener.
 */
export function recordFedDm(
  db: ProjectDb,
  linkId: string,
  localMember: string,
  remote: RemoteMember,
  authority: { project: string; thread: string } | null,
  now: number,
): FedDm {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const peer = tx
        .query<{ p: string }, [string]>(
          "SELECT peer_project_id AS p FROM links WHERE id=?1 AND state='active' AND allow_dm=1",
        )
        .get(linkId)?.p;
      if (peer === undefined) throw new StoreError({ kind: "forbidden" });
      const members = [localMember, remoteTx(tx, peer, remote.id, now)];
      let thread: string;
      if (authority === null) {
        // Kept here: one conversation per link instance. A DM of these two
        // over an earlier link stays that link's; a new link starts its own.
        const plain = dmThreadTx(tx, members, now);
        const bound = tx
          .query<{ l: string }, [string]>("SELECT link_id AS l FROM fed_dms WHERE thread_id=?1")
          .get(plain);
        thread =
          bound !== null && bound.l !== linkId
            ? taggedThreadTx(tx, members, `link/${linkId}`, now)
            : plain;
      } else {
        thread = taggedThreadTx(tx, members, `${authority.project}/${authority.thread}`, now);
      }
      const auth = authority ?? { project: me(tx), thread };
      tx.query(
        `INSERT INTO fed_dms(${COLS}, created_at) VALUES (?1,?2,?3,?4,?5,?6,
                       (SELECT id FROM principals WHERE kind='remote' AND remote_project_id=?3 AND remote_principal_id=?7),
                       ?8,?9)
                     ON CONFLICT(thread_id) DO NOTHING`,
      ).run(
        thread,
        linkId,
        peer,
        auth.project,
        auth.thread,
        localMember,
        remote.id,
        remote.name,
        now,
      );
      const dm = tx
        .query<FedDm, [string]>(`SELECT ${COLS} FROM fed_dms WHERE thread_id=?1`)
        .get(thread);
      if (
        dm === null ||
        dm.link_id !== linkId ||
        dm.authority_project_id !== auth.project ||
        dm.authority_thread_id !== auth.thread
      ) {
        throw new StoreError({
          kind: "invalid",
          message: "this DM is kept over another link or authority",
        });
      }
      return dm;
    }),
  );
}

/**
 * Queue `origin.sender`'s post `request` into DM `thread` (kept by the other
 * project) as a submission `opId` to its authority (a proposal into the
 * DM); with an `Idempotency-Key` record `op`, its reply (`render`) is kept
 * in the same transaction.
 */
export function submitToDm(
  db: ProjectDb,
  opId: string,
  thread: string,
  origin: Origin,
  request: string,
  now: number,
  op: OpRecord | null,
  render: (p: Proposal) => string,
): Queued {
  const dm = fedDm(db, thread);
  if (dm === null) throw new StoreError({ kind: "not_found" });
  if (dm.local_member !== origin.sender) throw new StoreError({ kind: "forbidden" });
  const to = {
    opId,
    owner: dm.authority_project_id,
    target: dm.authority_thread_id,
    link: dm.link_id,
    chat: "dm" as const,
  };
  return queueProposal(db, to, origin, request, now, op, render);
}
