/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The grouper's decision on a batch (no Rust counterpart). A batch waits for
// grouping while some of its Requests are `unsorted`, in no group, and may be
// grouped. The grouper's answer must name every one of them exactly once and
// keep each group within the project's size limit; an answer that does not is
// refused whole and makes no group. When the allowed attempts fail, every
// pending Request becomes a group of its own, the reason saying grouping
// failed. The writes run as the machine's account, which administers the project.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import type { RequestGroup } from "./request-groups.ts";
import { createGroupsTx, maxSizeTx, type NewGroup } from "./request-groups-write.ts";
import { rule } from "./work-sender.ts";
import { adminTx } from "./work-setup.ts";

/** One Request of a batch that waits for grouping. */
export interface Pending {
  id: string;
  code: string;
  issue_number: number;
  title: string;
  text: string;
}

const SELECT = `SELECT r.id AS id, r.code AS code, i.issue_number AS issue_number, r.title AS title,
    r.text AS text
  FROM intake_batch_items i JOIN work_requests r ON r.id = i.request_id
  WHERE i.state = 'unsorted' AND r.state NOT IN ('done', 'cancelled')
    AND r.approval NOT IN ('pending', 'rejected')
    AND NOT EXISTS (SELECT 1 FROM request_group_items g WHERE g.request_id = r.id)`;

/** The Requests of batch `batch` still waiting for the grouper, in the order the issues came. */
export function pendingTx(c: Database, batch: string): Pending[] {
  return c.query<Pending, [string]>(`${SELECT} AND i.batch_id = ?1 ORDER BY i.position`).all(batch);
}

/** The batches of the project with Requests waiting for the grouper, oldest first, with those Requests. */
export function batchesToGroup(db: ProjectDb): { batch: string; pending: Pending[] }[] {
  return read(db, (c) =>
    c
      .query<{ id: string }, []>(
        "SELECT id FROM intake_batches b WHERE EXISTS (SELECT 1 FROM intake_batch_items i WHERE i.batch_id = b.id AND i.state = 'unsorted') ORDER BY created_at, id",
      )
      .all()
      .map((b) => ({ batch: b.id, pending: pendingTx(c, b.id) }))
      .filter((b) => b.pending.length > 0),
  );
}

/**
 * The groups of `answer` for the `pending` Requests of a batch, each Request
 * named by its code exactly once and no group above `max`; else the refusal.
 */
export function checkAnswer(pending: Pending[], max: number, answer: NewGroup[]): NewGroup[] {
  const byCode = new Map(pending.map((p) => [p.code.toLowerCase(), p]));
  const seen = new Map<string, number>();
  for (const [n, g] of answer.entries()) {
    if (g.reason.trim() === "") throw rule(`Group ${n + 1} has no reason.`);
    if (g.requests.length === 0) throw rule(`Group ${n + 1} has no Requests.`);
    if (g.requests.length > max) {
      throw rule(
        `Group ${n + 1} holds ${g.requests.length} Requests: at most ${max} per group are allowed.`,
      );
    }
    for (const k of g.requests) {
      const p = byCode.get(k.toLowerCase());
      if (p === undefined) throw rule(`${k} is not a Request waiting in this batch.`);
      if (seen.has(p.code)) throw rule(`Request ${p.code} is named more than once.`);
      seen.set(p.code, n);
    }
  }
  const left = pending.filter((p) => !seen.has(p.code)).map((p) => p.code);
  if (left.length > 0) throw rule(`Requests left out: ${left.join(", ")}. Name every Request.`);
  return answer.map((g) => ({
    requests: g.requests.map((k) => (byCode.get(k.toLowerCase()) as Pending).id),
    reason: g.reason.trim(),
  }));
}

/**
 * Make the groups the grouper decided for batch `batch`, as `by` (who owns or
 * administers the project). All or none: an answer that names a Request twice
 * or not at all, or a group over the size limit, is refused and makes nothing.
 */
export function decideBatch(
  db: ProjectDb,
  batch: string,
  answer: NewGroup[],
  by: string,
): RequestGroup[] {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      const pending = pendingTx(tx, batch);
      if (pending.length === 0) throw rule(`Batch ${batch} has no Requests waiting for grouping.`);
      const checked = checkAnswer(pending, maxSizeTx(tx), answer);
      return createGroupsTx(tx, batch, checked, by, now(db));
    }),
  );
}

/** The reason of a group made because grouping failed. */
export const failedReason = (why: string): string =>
  `Grouping failed, so this Request goes alone: ${why.trim() || "the grouper gave no valid answer"}`.slice(
    0,
    2000,
  );

/** Grouping of batch `batch` failed for good (`why`): every waiting Request is a group of its own. */
export function groupAlone(db: ProjectDb, batch: string, why: string, by: string): RequestGroup[] {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      const pending = pendingTx(tx, batch);
      if (pending.length === 0) throw rule(`Batch ${batch} has no Requests waiting for grouping.`);
      const reason = failedReason(why);
      return createGroupsTx(
        tx,
        batch,
        pending.map((p) => ({ requests: [p.id], reason })),
        by,
        now(db),
      );
    }),
  );
}
