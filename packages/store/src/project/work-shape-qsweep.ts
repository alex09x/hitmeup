/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A question round waits in status `review` for a reviewer to claim it. If the
// last independent reviewer is revoked or loses its right to the chat before a
// claim, no lease exists to expire and nobody claims: this sweep notices that
// and sends the whole round to a person, so a Request never stalls.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { effectivePlanApprovalTx } from "./settings.ts";
import { type By, requestTx } from "./work.ts";
import { lineTx } from "./work-run-end.ts";
import { lineOf } from "./work-shape.ts";
import {
  LINE_MAX,
  type Line,
  NO_REVIEWER,
  oneLine,
  personBody,
  questionPlannerTx,
  REVIEW,
  roundToPerson,
} from "./work-shape-qreview.ts";
import { reviewerExists } from "./work-shape-qreviewer.ts";

/** A question round that waits for a claim, and the planner whose agent speaks for the sweep. */
export interface Unclaimed {
  request_id: string;
  agent_id: string;
}

/** The ids of the Requests in `review` that no running question review holds at `now`, oldest change first. */
function unclaimedIds(c: Database, now: number): string[] {
  return c
    .query<{ id: string }, [number, string]>(
      `SELECT r.id AS id FROM work_requests r JOIN work_shapes s ON s.request_id=r.id
         WHERE r.state='shaping' AND s.status=?2 AND r.cancel_pending=0
           AND NOT EXISTS(SELECT 1 FROM work_plan_reviews p WHERE p.request_id=r.id
             AND p.input='questions' AND p.state='running' AND p.lease_until>?1)
         ORDER BY r.updated_at, r.id`,
    )
    .all(now, REVIEW)
    .map(({ id }) => id);
}

/** Whether Request `id`'s question round, unclaimed at `now`, can no longer be reviewed. */
function stranded(c: Database, db: ProjectDb, id: string, now: number): string | null {
  const r = requestTx(c, id);
  const planner = questionPlannerTx(c, id);
  if (r === null || planner === null) return null;
  // A round stays with the reviewer only while plans are reviewed (auto) and one can take it.
  if (effectivePlanApprovalTx(c) === "auto" && reviewerExists(c, db, r, planner, now)) return null;
  return planner.agent_id;
}

/** The question rounds that wait for a claim with no independent reviewer left to take them. */
export function workQuestionRoundsStranded(db: ProjectDb): Unclaimed[] {
  const now = clock(db);
  return read(db, (c) =>
    unclaimedIds(c, now).flatMap((id) => {
      const agent = stranded(c, db, id, now);
      return agent === null ? [] : [{ request_id: id, agent_id: agent }];
    }),
  );
}

/**
 * Send the round of Request `id` to a person if it still waits for a claim with
 * no independent reviewer able to take it (journal entry `shape_auto_person`,
 * and the thread line `line` allows); whether it moved.
 */
export function workQuestionRoundRecheck(db: ProjectDb, id: string, line: Line | null): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const now = clock(db);
      if (!unclaimedIds(tx, now).includes(id)) return false;
      const agent = stranded(tx, db, id, now);
      const r = requestTx(tx, id);
      if (agent === null || r === null) return false;
      const by: By = { actor: agent, role: null, now };
      const say = () =>
        line === null
          ? null
          : lineTx(
              db,
              tx,
              lineOf(line.post, r.thread_id),
              oneLine(personBody(r, NO_REVIEWER), LINE_MAX),
              line.max,
            );
      return roundToPerson(tx, r, by, NO_REVIEWER, say, null);
    }),
  );
}
