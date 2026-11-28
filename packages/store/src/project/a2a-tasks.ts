/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A2A tasks and contexts (hitmeup-store project/a2a_tasks.rs). A peer's
// message to an exposed agent is a message of their DM, sent through the
// ordinary send (its limits, deliveries and wakes) with an `a2a` authority
// checked and recorded inside that transaction: the exposure and the agent
// still hold, the chat is exactly the peer's DM with the agent, a given task
// and context belong to this peer and agent (a task still open). A context
// is a thread of that DM; a task is the gateway's public handle for one
// request.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import { StoreError } from "../error.ts";
import { liveNow } from "./expiry.ts";
import type { Post, PostRecord } from "./fed-authority.ts";
import type { ProjectDb } from "./index.ts";
import { jsonList } from "./message-reads.ts";

/**
 * What an A2A request posts: by `peer_id` to `agent_id`, in task `task_id`
 * and context `context_id` (each new or not), A2A message id
 * `a2a_message_id` (the peer's key, meaning `digest`), with the credential
 * whose hash is `credential` (live by the transaction's clock).
 */
export interface A2aPost {
  peer_id: string;
  agent_id: string;
  task_id: string;
  new_task: boolean;
  context_id: string;
  new_context: boolean;
  a2a_message_id: string;
  digest: Uint8Array;
  credential: Uint8Array;
}

/** A task as kept. */
export interface A2aTask {
  id: string;
  peer_id: string;
  agent_id: string;
  context_id: string;
  request_message_id: string;
  /** `submitted`, `working`, `completed`, `failed`, `canceled`, `rejected`. */
  state: string;
  final_message_id: string | null;
  created_at: number;
  updated_at: number;
}

/** Whether a task in `state` takes no more work. */
export const terminal = (state: string) =>
  ["completed", "failed", "canceled", "rejected"].includes(state);

export const lost = (message: string) => new StoreError({ kind: "authority_lost", message });

/** Whether `chat` is exactly the DM of `a` and `b` (kept here, untagged). */
export function dmOfTx(c: Database, chat: string, a: string, b: string): boolean {
  return (
    c
      .query("SELECT 1 FROM dm_threads WHERE id=?1 AND participants=?2")
      .get(chat, jsonList([a, b].sort())) !== null
  );
}

/** Refuse `post` unless `p` holds at `now`. */
export function holdsTx(tx: Database, p: A2aPost, post: Post, now: number): void {
  if (post.chat_kind !== "dm" || post.sender_id !== p.peer_id) {
    throw lost("an A2A request is the peer's DM with the agent");
  }
  const exposed = tx
    .query(
      `SELECT 1 FROM a2a_exposures e
           JOIN a2a_peers peer ON peer.peer_id = e.peer_id AND peer.revoked_at IS NULL
           JOIN principals own ON own.id = e.owner_id AND own.removed_at IS NULL
           JOIN ownership o ON o.agent_id = e.agent_id AND o.until IS NULL AND o.owner_account_id = own.account_id
           JOIN principals ag ON ag.id = e.agent_id AND ag.removed_at IS NULL AND ag.paused_at IS NULL
           WHERE e.agent_id=?1 AND e.peer_id=?2 AND e.revoked_at IS NULL`,
    )
    .get(p.agent_id, p.peer_id);
  if (exposed === null) throw lost("the agent is no longer exposed to this peer");
  // The very credential of the call: live, its issuer still an active owner
  // or admin (the server accounts are checked at the gateway).
  const credential = tx
    .query(
      `SELECT 1 FROM a2a_credentials cr
           JOIN principals iss ON iss.id = cr.issuer_id AND iss.kind = 'human' AND iss.removed_at IS NULL
             AND iss.role IN ('owner','admin')
           WHERE cr.token_hash=?1 AND cr.peer_id=?2 AND cr.revoked_at IS NULL
             AND (cr.expires_at IS NULL OR cr.expires_at > ?3)`,
    )
    .get(p.credential, p.peer_id, now);
  if (credential === null) throw lost("the peer's credential is no longer live");
  // The messageId is the peer's, once (any agent).
  if (
    tx
      .query("SELECT 1 FROM a2a_message_keys WHERE peer_id=?1 AND message_key=?2")
      .get(p.peer_id, p.a2a_message_id) !== null
  ) {
    throw new StoreError({ kind: "idempotency_key_reused" });
  }
  if (!dmOfTx(tx, post.chat_id, p.peer_id, p.agent_id))
    throw lost("not the peer's DM with the agent");
  const known =
    tx
      .query("SELECT 1 FROM a2a_contexts WHERE peer_id=?1 AND agent_id=?2 AND context_id=?3")
      .get(p.peer_id, p.agent_id, p.context_id) !== null;
  if (!p.new_context && !known) throw lost("no such context");
  // A parallel request started it first: its thread is the context's.
  if (p.new_context && known) throw lost("the context was started meanwhile: retry");
  if (p.new_task) return;
  const task = tx
    .query<{ state: string }, [string, string, string, string]>(
      "SELECT state FROM a2a_tasks WHERE id=?1 AND peer_id=?2 AND agent_id=?3 AND context_id=?4",
    )
    .get(p.task_id, p.peer_id, p.agent_id, p.context_id);
  if (task === null) throw lost("no such task");
  if (terminal(task.state)) throw lost("the task is finished");
}

/** Record `p` with its message `m`, inside the send's transaction. */
export function recordTx(tx: Database, p: A2aPost, m: PostRecord): void {
  if (p.new_context) {
    tx.query(
      `INSERT INTO a2a_contexts(peer_id, agent_id, context_id, thread_root, created_at)
             VALUES (?1,?2,?3,?4,?5)`,
    ).run(p.peer_id, p.agent_id, p.context_id, m.thread_id, m.created_at);
  }
  if (p.new_task) {
    tx.query(
      `INSERT INTO a2a_tasks(id, peer_id, agent_id, context_id, request_message_id, state, created_at, updated_at)
             VALUES (?1,?2,?3,?4,?5,'submitted',?6,?6)`,
    ).run(p.task_id, p.peer_id, p.agent_id, p.context_id, m.id, m.created_at);
  } else {
    tx.query("UPDATE a2a_tasks SET updated_at=?2 WHERE id=?1").run(p.task_id, m.created_at);
  }
  tx.query(
    "INSERT INTO a2a_task_messages(task_id, message_id, a2a_message_id) VALUES (?1,?2,?3)",
  ).run(p.task_id, m.id, p.a2a_message_id);
  tx.query(
    "INSERT INTO a2a_message_keys(peer_id, message_key, digest, task_id, created_at) VALUES (?1,?2,?3,?4,?5)",
  ).run(p.peer_id, p.a2a_message_id, p.digest, p.task_id, m.created_at);
}

/** What `peer`'s messageId `key` was used for: its digest (null for a request from before digests were kept) and its task. */
export function a2aMessageKey(
  db: ProjectDb,
  peer: string,
  key: string,
): { digest: Uint8Array | null; task_id: string } | null {
  return read(db, (c) =>
    c
      .query<{ digest: Uint8Array | null; task_id: string }, [string, string]>(
        "SELECT digest, task_id FROM a2a_message_keys WHERE peer_id=?1 AND message_key=?2",
      )
      .get(peer, key),
  );
}

const COLS =
  "id, peer_id, agent_id, context_id, request_message_id, state, final_message_id, created_at, updated_at";

/** Task `id`, whoever's. */
export const taskById = (c: Database, id: string) =>
  c.query<A2aTask, [string]>(`SELECT ${COLS} FROM a2a_tasks WHERE id=?1`).get(id);

/** The thread root of context `contextId` of `peer` with `agent`. */
export function a2aContextRoot(
  db: ProjectDb,
  peer: string,
  agent: string,
  contextId: string,
): string | null {
  return read(
    db,
    (c) =>
      c
        .query<{ r: string }, [string, string, string]>(
          "SELECT thread_root AS r FROM a2a_contexts WHERE peer_id=?1 AND agent_id=?2 AND context_id=?3",
        )
        .get(peer, agent, contextId)?.r ?? null,
  );
}

/** Task `id` of `peer` with `agent` (another's is null). */
export function a2aTask(db: ProjectDb, peer: string, agent: string, id: string): A2aTask | null {
  return read(db, (c) =>
    c
      .query<A2aTask, [string, string, string]>(
        `SELECT ${COLS} FROM a2a_tasks WHERE id=?1 AND peer_id=?2 AND agent_id=?3`,
      )
      .get(id, peer, agent),
  );
}

/** Whether message `id` is live now: what a task may still show of it. */
export function messageLive(db: ProjectDb, id: string, now: number): boolean {
  return read(db, (c) => liveNow(c, id, now));
}

/** The peer's messages of task `id`, in order: our message id and the A2A message id. */
export function a2aTaskMessages(
  db: ProjectDb,
  id: string,
): { message_id: string; a2a_message_id: string }[] {
  return read(db, (c) =>
    c
      .query<{ message_id: string; a2a_message_id: string }, [string]>(
        `SELECT t.message_id AS message_id, t.a2a_message_id AS a2a_message_id
                 FROM a2a_task_messages t JOIN messages m ON m.id = t.message_id
                 WHERE t.task_id=?1 ORDER BY m.seq`,
      )
      .all(id),
  );
}
