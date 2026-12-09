/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Issue batches (no Rust counterpart): everything one poll of a repository
// found new, recorded together with the Requests it made. With grouping on
// the Requests of a batch are `unsorted`: they wait for the grouper and do
// not start work. With grouping off they are `ordinary` Requests, as before.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";
import { effectiveTx } from "./settings.ts";

/** What a Request of a batch is waiting for. */
export type BatchItemState = "unsorted" | "ordinary";

/** One Request of a batch. */
export interface BatchItem {
  request_id: string;
  issue_number: number;
  state: BatchItemState;
}

/** A batch with its Requests, in the order the issues were handed in. */
export interface IntakeBatch {
  id: string;
  /** The repository binding whose poll made it. */
  binding: string;
  /** Whether grouping was on when it was made. */
  grouping: boolean;
  created_at: number;
  items: BatchItem[];
}

/** Whether grouping is on in the project of `c`. */
export const groupingOnTx = (c: Database): boolean => effectiveTx(c, "grouping");

/**
 * Put Request `requestId` of issue `number` into batch `batchId` (made with
 * the first Request that joins it): `unsorted` when `grouping`, else ordinary.
 */
export function joinBatchTx(
  c: Database,
  batchId: string,
  binding: string,
  grouping: boolean,
  requestId: string,
  number: number,
  by: string,
  at: number,
): void {
  c.query(
    `INSERT OR IGNORE INTO intake_batches(id, binding, grouping, created_at, created_by)
       VALUES (?1,?2,?3,?4,?5)`,
  ).run(batchId, binding, grouping ? 1 : 0, at, by);
  const n =
    c
      .query<{ n: number }, [string]>(
        "SELECT count(*) AS n FROM intake_batch_items WHERE batch_id=?1",
      )
      .get(batchId)?.n ?? 0;
  c.query(
    `INSERT INTO intake_batch_items(request_id, batch_id, issue_number, state, position)
       VALUES (?1,?2,?3,?4,?5)`,
  ).run(requestId, batchId, number, grouping ? "unsorted" : "ordinary", n);
}

/** Every batch of the project with its Requests, oldest first. */
export function intakeBatches(db: ProjectDb): IntakeBatch[] {
  return read(db, (c) => {
    const items = c
      .query<BatchItem & { batch_id: string }, []>(
        `SELECT batch_id, request_id, issue_number, state FROM intake_batch_items ORDER BY batch_id, position`,
      )
      .all();
    return c
      .query<{ id: string; binding: string; grouping: number; created_at: number }, []>(
        "SELECT id, binding, grouping, created_at FROM intake_batches ORDER BY created_at, id",
      )
      .all()
      .map((b) => ({
        id: b.id,
        binding: b.binding,
        grouping: b.grouping === 1,
        created_at: b.created_at,
        items: items
          .filter((i) => i.batch_id === b.id)
          .map(({ request_id, issue_number, state }) => ({ request_id, issue_number, state })),
      }));
  });
}
