/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The outbound A2A outbox (hitmeup-store project/a2a_outbox.rs).
// - A member's DM to a live remote agent is queued in the SAME transaction
//   as the message (an `a2a_out` authority): a committed message is sent, an
//   aborted one never.
// - States: `queued` (not accepted yet) -> `accepted` (the remote's task is
//   known and open) -> `completed`, `failed`, `canceled`, `rejected`.
// - The request is frozen before its first send (`request`), so every retry
//   asks exactly the same.
// - An answer of the remote comes back as a message from it into the DM,
//   replying to the request, once per key (an `a2a_import` authority), only
//   while the remote is live and the entry open. Our own failure notice is
//   kept with the terminal state (`notice`) and delivered until it is.

import type { Database } from "bun:sqlite";
import { dmOfTx, lost } from "./a2a-tasks.ts";
import type { Post, PostRecord } from "./fed-authority.ts";

/**
 * An answer of remote `remote_id` (its key `remote_message_id`) to our
 * request `request_id`; `notice`: our own failure notice, not the remote's
 * content.
 */
export interface A2aImport {
  remote_id: string;
  remote_message_id: string;
  request_id: string;
  notice: boolean;
}

/** An outbox entry. */
export interface OutEntry {
  message_id: string;
  remote_id: string;
  thread_id: string;
  sender_id: string;
  state: string;
  remote_task_id: string | null;
  attempts: number;
  created_at: number;
  /** The frozen request (JSON), once it was first sent. */
  request: string | null;
  /** A failure notice still to deliver. */
  notice: string | null;
  /** The context the remote task was accepted in. */
  remote_context_id: string | null;
}

export const COLS =
  "message_id, remote_id, thread_id, sender_id, state, remote_task_id, attempts, created_at, request, notice, remote_context_id";

/** Whether remote `id` is live (registered, not revoked, not removed). */
function liveTx(tx: Database, id: string): boolean {
  return (
    tx
      .query(
        `SELECT 1 FROM a2a_remotes r JOIN principals p ON p.id = r.principal_id
           WHERE r.principal_id=?1 AND r.revoked_at IS NULL AND p.removed_at IS NULL`,
      )
      .get(id) !== null
  );
}

/** Refuse `post` to remote `remote` unless it is a local member's DM with exactly that live remote. */
export function outHoldsTx(tx: Database, remote: string, post: Post): void {
  if (!liveTx(tx, remote)) throw lost("the remote agent is revoked");
  const local =
    tx
      .query("SELECT 1 FROM principals WHERE id=?1 AND kind IN ('human','agent','service')")
      .get(post.sender_id) !== null;
  if (post.chat_kind !== "dm" || !local || !dmOfTx(tx, post.chat_id, post.sender_id, remote)) {
    throw lost("a remote agent is sent to in a DM of one member with it");
  }
}

/** Queue `m` for remote `remote` (checked just before). */
export function outRecordTx(tx: Database, remote: string, m: PostRecord): void {
  tx.query(
    `INSERT INTO a2a_outbox(message_id, remote_id, thread_id, sender_id, state, next_attempt_at, created_at, updated_at)
         VALUES (?1,?2,?3,?4,'queued',?5,?5,?5)`,
  ).run(m.id, remote, m.chat_id, m.sender_id, m.created_at);
}

/**
 * Refuse an imported answer unless it is the remote's, into the DM of the
 * request, not imported before, and its sender is still here (an agent or
 * service: with its current owner still a member); the remote's content
 * also needs the remote live and the entry open.
 */
export function importHoldsTx(tx: Database, i: A2aImport, post: Post): void {
  const entry = tx
    .query<{ open: number }, [string, string, string]>(
      `SELECT o.state IN ('queued','accepted') AS open FROM a2a_outbox o JOIN principals s ON s.id = o.sender_id
             WHERE o.message_id=?1 AND o.remote_id=?2 AND o.thread_id=?3 AND s.removed_at IS NULL
               AND (s.kind = 'human' OR EXISTS (SELECT 1 FROM ownership w
                 JOIN principals own ON own.account_id = w.owner_account_id AND own.kind = 'human'
                   AND own.removed_at IS NULL
                 WHERE w.agent_id = s.id AND w.until IS NULL))`,
    )
    .get(i.request_id, i.remote_id, post.chat_id);
  if (entry === null) {
    throw lost("an answer of a remote agent goes into its request's DM, to a sender still here");
  }
  if (post.chat_kind !== "dm" || post.sender_id !== i.remote_id) {
    throw lost("an answer of a remote agent goes into its request's DM");
  }
  if (!i.notice && !(entry.open !== 0 && liveTx(tx, i.remote_id))) {
    throw lost("the request is no longer waiting for this remote");
  }
  if (
    tx
      .query("SELECT 1 FROM a2a_imports WHERE remote_id=?1 AND remote_message_id=?2")
      .get(i.remote_id, i.remote_message_id) !== null
  ) {
    throw lost("this answer is here already");
  }
}

/** Remember imported answer `m`. */
export function importRecordTx(tx: Database, i: A2aImport, m: PostRecord): void {
  tx.query(
    "INSERT INTO a2a_imports(remote_id, remote_message_id, message_id) VALUES (?1,?2,?3)",
  ).run(i.remote_id, i.remote_message_id, m.id);
}
