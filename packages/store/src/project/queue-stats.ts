/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How many Tickets the Queue landed in a window of hours (no Rust counterpart):
// the measurement of the merge train. The time of a landing is the journal row
// of the Ticket's move to done by a Queue step (op `queue_step`), not the
// entry; a Ticket is a batch Ticket when its done entry has a batch_id.

import { read } from "../conn.ts";
import { now as clock, type ProjectDb } from "./index.ts";

export const HOUR_MS = 3_600_000;

/** One hour of the window: its start (unix ms) and the Tickets landed in it. */
export interface HourCount {
  hour: number;
  landed: number;
}

export interface QueueStats {
  hours: number;
  landed: number;
  per_hour: number;
  by_hour: HourCount[];
  by_batch: number;
  single: number;
  batches: number;
  mean_batch: number;
}

interface Landing {
  at: number;
  repo: string;
  batch_id: number | null;
}

/**
 * The Tickets that became Done through the Queue in the `hours` hours before `at` (default: now),
 * of one repository when `repo` is given. The hours are the `hours` consecutive hours ending at
 * `at`, oldest first, empty ones included.
 */
export function queueStats(
  db: ProjectDb,
  hours: number,
  repo: string | null = null,
  at: number = clock(db),
): QueueStats {
  const from = at - hours * HOUR_MS;
  const rows = read(db, (c) =>
    c
      .query<Landing, [number, number]>(
        `SELECT l.created_at AS at, q.repo AS repo, q.batch_id AS batch_id
           FROM work_log l
           JOIN work_queue q ON q.id = (SELECT max(id) FROM work_queue
                                         WHERE ticket_id = l.item_id AND phase = 'done')
          WHERE l.item_kind = 'ticket' AND l.op = 'queue_step' AND l.to_state = 'done'
            AND l.created_at > ?1 AND l.created_at <= ?2`,
      )
      .all(from, at),
  );
  const mine = rows.filter((r) => repo === null || r.repo.toLowerCase() === repo.toLowerCase());
  const counts = new Array<number>(hours).fill(0);
  for (const r of mine) {
    const i = Math.min(hours - 1, Math.floor((r.at - from) / HOUR_MS));
    counts[i] = (counts[i] ?? 0) + 1;
  }
  const batched = mine.filter((r) => r.batch_id !== null);
  const batches = new Set(batched.map((r) => r.batch_id)).size;
  return {
    hours,
    landed: mine.length,
    per_hour: mine.length / hours,
    by_hour: counts.map((landed, i) => ({ hour: from + i * HOUR_MS, landed })),
    by_batch: batched.length,
    single: mine.length - batched.length,
    batches,
    mean_batch: batches === 0 ? 0 : batched.length / batches,
  };
}
