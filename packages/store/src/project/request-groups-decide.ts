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
// failed. An entry of the answer may instead `join` an open group (in
// proposed, approved or working, with room), the reason stored; the fallback
// joins only the Requests it is told to, each with a reason. The writes run as the machine's account, which administers the project.

import type { Database } from "bun:sqlite";
import type { groups } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { groupTx, type RequestGroup } from "./request-groups.ts";
import { joinProblem, joinTx } from "./request-groups-join.ts";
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

/** An entry of the answer: a new group, or Requests that join the open group `join`. */
export type Placed = NewGroup & { join?: string | undefined };

/**
 * The entries of `answer` for the `pending` Requests of a batch, each Request
 * named by its code exactly once and no new group above `max`; else the refusal.
 * A joining entry is checked against its group later, in the transaction.
 */
export function checkAnswer(pending: Pending[], max: number, answer: Placed[]): Placed[] {
  const byCode = new Map(pending.map((p) => [p.code.toLowerCase(), p]));
  const seen = new Map<string, number>();
  for (const [n, g] of answer.entries()) {
    if (g.reason.trim() === "") throw rule(`Group ${n + 1} has no reason.`);
    if (g.requests.length === 0) throw rule(`Group ${n + 1} has no Requests.`);
    if (g.join === undefined && g.requests.length > max) {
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
    ...(g.join === undefined ? {} : { join: g.join }),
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
  answer: Placed[],
  by: string,
): RequestGroup[] {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      const pending = pendingTx(tx, batch);
      if (pending.length === 0) throw rule(`Batch ${batch} has no Requests waiting for grouping.`);
      const checked = checkAnswer(pending, maxSizeTx(tx), answer);
      const at = now(db);
      const joined = new Set<string>();
      for (const g of checked) {
        if (g.join === undefined) continue;
        const problem = joinProblem(tx, g.join, g.requests.length, g.reason);
        if (problem !== null) throw rule(problem);
        joined.add(joinTx(tx, g.join, g.requests, g.reason, by, at));
      }
      const fresh = checked.filter((g) => g.join === undefined);
      const made = fresh.length === 0 ? [] : createGroupsTx(tx, batch, fresh, by, at);
      return [...[...joined].map((id) => groupTx(tx, id) as RequestGroup), ...made];
    }),
  );
}

/** The reason of a group made because grouping failed. */
export const failedReason = (why: string): string =>
  `Grouping failed, so this Request goes alone: ${why.trim() || "the grouper gave no valid answer"}`.slice(
    0,
    2000,
  );

/**
 * Grouping of batch `batch` failed for good (`why`): every waiting Request is a
 * group of its own, except those with a join decision (`joins`, each with a
 * reason) whose group takes them: those join it, the reason stored. A decision
 * that is malformed (empty reason, a Request not waiting, a Request twice)
 * refuses the call; one whose group is unknown, full or closed to Requests
 * leaves its Request in a group of its own. Without decisions nothing joins.
 */
export function groupAlone(
  db: ProjectDb,
  batch: string,
  why: string,
  by: string,
  joins: groups.FallbackJoin[] = [],
): RequestGroup[] {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      const pending = pendingTx(tx, batch);
      if (pending.length === 0) throw rule(`Batch ${batch} has no Requests waiting for grouping.`);
      const byCode = new Map(pending.map((p) => [p.code.toLowerCase(), p]));
      const decided = new Map<string, groups.FallbackJoin>();
      for (const j of joins) {
        const p = byCode.get(j.request.toLowerCase());
        if (p === undefined) throw rule(`${j.request} is not a Request waiting in this batch.`);
        if (decided.has(p.id)) throw rule(`Request ${p.code} has more than one join decision.`);
        if (j.reason.trim() === "") throw rule(`The join of ${p.code} has no reason.`);
        decided.set(p.id, j);
      }
      const at = now(db);
      const reason = failedReason(why);
      const joined = new Set<string>();
      const alone: NewGroup[] = [];
      for (const p of pending) {
        const j = decided.get(p.id);
        if (j !== undefined && joinProblem(tx, j.group, 1, j.reason) === null) {
          joined.add(joinTx(tx, j.group, [p.id], j.reason, by, at));
        } else {
          alone.push({ requests: [p.id], reason });
        }
      }
      const made = alone.length === 0 ? [] : createGroupsTx(tx, batch, alone, by, at);
      return [...[...joined].map((id) => groupTx(tx, id) as RequestGroup), ...made];
    }),
  );
}
