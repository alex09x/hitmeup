/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The coordinator jobs of an ask (no Rust reference): a message of the peer
// that arrives in an open ask thread of this project (the question of the
// peer's planner) starts one job for this project's coordinator, once. A
// person's word in the thread, or the end of the ask, ends the wait.

import type { Database } from "bun:sqlite";
import { getAsk } from "./work-ask.ts";
import { reachedTx } from "./work-ask-rounds.ts";

/** How long a claim of a job holds (ms). */
export const JOB_LEASE_MS = 10 * 60_000;

/** One coordinator job: the question `message_id` of ask `ask_id` over `link_id`. */
export interface AskJob {
  link_id: string;
  ask_id: string;
  message_id: string;
  /** `ready`, `running`, `done`, `failed` or `cancelled`. */
  status: string;
  fence: number;
  agent_id: string | null;
  lease_until: number;
  note: string | null;
  /** The knowledge-base entries of the rules the machine could not fetch, each with its reason; whole. */
  rules_missing: string | null;
  created_at: number;
  updated_at: number;
}

export const JOB_COLS =
  "link_id, ask_id, message_id, status, fence, agent_id, lease_until, note, rules_missing, created_at, updated_at";

/**
 * A question of the peer arrived for ask `ask` over `link`: a job is made for
 * it when the ask is open here, and none when one exists for that question.
 * Whether a job was made.
 */
export function startJobTx(
  tx: Database,
  link: string,
  ask: string,
  message: string,
  now: number,
): boolean {
  const own = getAsk(tx, link, ask);
  if (own === null || own.outcome !== null) return false;
  // A chain ask has no Ticket for the coordinator to answer from.
  if (own.ticket_id === null) return false;
  // At the round limit the conversation stopped: no new coordinator job.
  if (reachedTx(tx, link, ask)) return false;
  return (
    tx
      .query(
        `INSERT OR IGNORE INTO work_ask_jobs(link_id,ask_id,message_id,status,created_at,updated_at)
          VALUES(?1,?2,?3,'ready',?4,?4)`,
      )
      .run(link, ask, message, now).changes !== 0
  );
}

/** The jobs of ask `ask` that wait or run end with `note`: the wait is over. */
export function cancelJobsTx(
  tx: Database,
  link: string,
  ask: string,
  note: string,
  now: number,
): void {
  tx.query(
    `UPDATE work_ask_jobs SET status='cancelled',note=?3,updated_at=?4,lease_until=0
      WHERE link_id=?1 AND ask_id=?2 AND status IN ('ready','running')`,
  ).run(link, ask, note, now);
}

/** The job for question `message` of ask `ask` over `link`. */
export function jobTx(tx: Database, link: string, ask: string, message: string): AskJob | null {
  return tx
    .query<AskJob, [string, string, string]>(
      `SELECT ${JOB_COLS} FROM work_ask_jobs WHERE link_id=?1 AND ask_id=?2 AND message_id=?3`,
    )
    .get(link, ask, message);
}
