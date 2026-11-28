/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How an A2A task moves (hitmeup-store project/a2a_task_states.rs):
// - The addressed agent answers in the task's DM; a progress answer makes it
//   `working`, a FINAL answer makes it `completed` or `failed`, in the
//   send's transaction as one compare-and-set: exactly one final wins, a
//   finished task never reopens, and nobody else answers it.
// - A request is HANDED once the agent may have seen it: the transaction
//   that decides to show its body (or lets the agent read, take or ack it)
//   marks the agent's delivery `handed_at`.
// - CancelTask cancels only a task none of whose requests was handed, in one
//   IMMEDIATE transaction with retiring them from the agent's inbox:
//   whichever of the hand and the cancel commits first wins.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { type A2aTask, dmOfTx, lost, taskById, terminal } from "./a2a-tasks.ts";
import type { Post, PostRecord } from "./fed-authority.ts";
import type { ProjectDb } from "./index.ts";

/** The selectors of a message an A2A peer sent (a fast filter: the task tables decide). */
export const A2A_SELECTORS = '{"chat":"a2a"}';

/** The agent's answer to task `task_id`: progress (`final_state` null) or final (`completed` or `failed`). */
export interface A2aReply {
  task_id: string;
  final_state: string | null;
}

/** What a CancelTask did: canceled (now or before), no such task, or not cancelable and why. */
export type Cancel = { canceled: true } | { not_found: true } | { not_cancelable: string };

type TaskRow = { peer_id: string; agent_id: string; state: string };

const taskTx = (tx: Database, id: string) =>
  tx.query<TaskRow, [string]>("SELECT peer_id, agent_id, state FROM a2a_tasks WHERE id=?1").get(id);

/** Refuse `post` (an answer) unless `r` holds. */
export function holdsTx(tx: Database, r: A2aReply, post: Post): void {
  if (r.final_state !== null && r.final_state !== "completed" && r.final_state !== "failed") {
    throw lost("a final answer completes or fails the task");
  }
  const t = taskTx(tx, r.task_id);
  if (t === null) throw lost("no such task");
  if (post.sender_id !== t.agent_id) throw lost("only the agent the task was sent to answers it");
  if (post.chat_kind !== "dm" || !dmOfTx(tx, post.chat_id, t.peer_id, t.agent_id)) {
    throw lost("a task is answered in its DM with the peer");
  }
  if (terminal(t.state)) throw lost("the task is finished");
}

/**
 * Refuse answer `m` outside its task's thread (the thread of the task's
 * context): one task never splits across threads.
 */
export function threadTx(tx: Database, r: A2aReply, m: PostRecord): void {
  const root = tx
    .query<{ r: string }, [string]>(
      `SELECT c.thread_root AS r FROM a2a_tasks t JOIN a2a_contexts c
               ON c.peer_id = t.peer_id AND c.agent_id = t.agent_id AND c.context_id = t.context_id
             WHERE t.id=?1`,
    )
    .get(r.task_id);
  if (root?.r !== m.thread_id)
    throw lost("an answer goes in its task's thread: reply to its request");
}

/** Record answer `m` (checked just before, same transaction). Answering shows the agent had the requests: they are handed. */
export function recordTx(tx: Database, r: A2aReply, m: PostRecord): void {
  tx.query(
    "INSERT INTO a2a_task_messages(task_id, message_id, a2a_message_id) VALUES (?1,?2,?2)",
  ).run(r.task_id, m.id);
  tx.query(
    `UPDATE deliveries SET handed_at=COALESCE(handed_at, ?3)
         WHERE recipient_id=?2 AND message_id IN (SELECT message_id FROM a2a_task_messages WHERE task_id=?1)`,
  ).run(r.task_id, m.sender_id, m.created_at);
  if (r.final_state === null) {
    tx.query(
      `UPDATE a2a_tasks SET state=CASE state WHEN 'submitted' THEN 'working' ELSE state END,
                   updated_at=?2 WHERE id=?1`,
    ).run(r.task_id, m.created_at);
    return;
  }
  const { changes } = tx
    .query(
      `UPDATE a2a_tasks SET state=?2, final_message_id=?3, updated_at=?4
                 WHERE id=?1 AND state IN ('submitted','working')`,
    )
    .run(r.task_id, r.final_state, m.id, m.created_at);
  if (changes !== 1) throw lost("the task is finished");
}

/** The task, agent and state of the peer's message `id`, if it is one. */
const requestTx = (c: Database, id: string) =>
  c
    .query<{ id: string; agent_id: string; state: string }, [string]>(
      `SELECT t.id AS id, t.agent_id AS agent_id, t.state AS state FROM a2a_task_messages tm
           JOIN a2a_tasks t ON t.id = tm.task_id
           JOIN messages m ON m.id = tm.message_id AND m.sender_id = t.peer_id
         WHERE tm.message_id=?1`,
    )
    .get(id);

/** The task message `id` belongs to (a request or an answer). */
export function a2aTaskOfMessage(db: ProjectDb, id: string): A2aTask | null {
  return read(db, (c) => {
    const t = c
      .query<{ t: string }, [string]>(
        "SELECT task_id AS t FROM a2a_task_messages WHERE message_id=?1",
      )
      .get(id);
    return t === null ? null : taskById(c, t.t);
  });
}

/** Hand message `id` to its agent if it is an A2A request: whether it may be shown (false: its task was canceled). Anything else: true. */
export function handA2a(db: ProjectDb, id: string, now: number): boolean {
  // Most reads: not a request, or handed already.
  const seen = read(db, (c) => {
    const r = requestTx(c, id);
    if (r === null) return null;
    const d = c
      .query<{ h: number | null }, [string, string]>(
        "SELECT handed_at AS h FROM deliveries WHERE message_id=?1 AND recipient_id=?2",
      )
      .get(id, r.agent_id);
    return { state: r.state, handed: d?.h ?? null };
  });
  if (seen === null) return true;
  if (seen.state === "canceled") return false;
  if (seen.handed !== null) return true;
  return write(db, (c) =>
    immediate(c, (tx) => {
      const r = requestTx(tx, id);
      if (r === null) return true;
      if (r.state === "canceled") return false;
      tx.query(
        "UPDATE deliveries SET handed_at=?3 WHERE message_id=?1 AND recipient_id=?2 AND handed_at IS NULL",
      ).run(id, r.agent_id, now);
      return true;
    }),
  );
}

/** CancelTask `id` of `peer` with `agent`. */
export function cancelA2aTask(
  db: ProjectDb,
  peer: string,
  agent: string,
  id: string,
  now: number,
): Cancel {
  return write(db, (c) =>
    immediate(c, (tx): Cancel => {
      const t = taskTx(tx, id);
      if (t === null || t.peer_id !== peer || t.agent_id !== agent) return { not_found: true };
      if (t.state === "canceled") return { canceled: true };
      if (terminal(t.state)) return { not_cancelable: `the task is ${t.state}` };
      if (t.state === "working") return { not_cancelable: "the agent is working on it" };
      const handed = tx
        .query(
          `SELECT 1 FROM a2a_task_messages tm JOIN deliveries d
                   ON d.message_id = tm.message_id AND d.recipient_id=?2
                 WHERE tm.task_id=?1 AND d.handed_at IS NOT NULL`,
        )
        .get(id, agent);
      if (handed !== null) return { not_cancelable: "the agent has the request already" };
      tx.query("UPDATE a2a_tasks SET state='canceled', updated_at=?2 WHERE id=?1").run(id, now);
      tx.query(
        `UPDATE deliveries SET retired_at=?3, retired_reason='task_canceled', updated_at=?3
                 WHERE recipient_id=?2 AND retired_at IS NULL
                   AND message_id IN (SELECT message_id FROM a2a_task_messages WHERE task_id=?1)`,
      ).run(id, agent, now);
      return { canceled: true };
    }),
  );
}
