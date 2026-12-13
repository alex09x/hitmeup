/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Requests whose draft (or question round) waits for a plan review, and
// the planner of a draft: read by the plan review claim (work-plan-review.ts)
// and by the reviewer's ready hint (worker-team-ready.ts).

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";
import { heldByGroupTx } from "./request-groups-order.ts";
import { effectivePlanApprovalTx } from "./settings.ts";
import { reviewHeld } from "./work-plan-review-limits.ts";
import { awaitingQuestionIds } from "./work-shape-qreview.ts";

/** The agent and model family of the Shape Run that wrote the current draft. */
export interface Planner {
  agent_id: string;
  family: string | null;
  model?: string | null;
  route_family?: string | null;
}

interface DraftPlanner extends Planner {
  submitted_at: number | null;
}

/** The planner of Request `id`'s latest draft: its newest Shape Run that ended with one. */
export function plannerTx(c: Database, id: string): DraftPlanner | null {
  return c
    .query<DraftPlanner, [string]>(
      `SELECT h.agent_id AS agent_id, s.family AS family, w.route->>'family' AS route_family,
              COALESCE(w.route->>'model', s.model) AS model,
              COALESCE(l.created_at, NULLIF(s.created_at, 0)) AS submitted_at FROM work_shape_runs h
         LEFT JOIN work_sources s ON s.run_id=h.id
         LEFT JOIN work_run_routes w ON w.run_id=h.id
         LEFT JOIN work_log l ON l.item_kind='request' AND l.item_id=h.request_id
                              AND l.rev=h.outcome->>'rev' AND l.op='shape_finished'
         WHERE h.request_id=?1 AND h.state='done' AND h.outcome->>'shape'='draft'
         ORDER BY h.request_rev DESC LIMIT 1`,
    )
    .get(id);
}

/** `plannerTx` for a caller that holds a ProjectDb, not a connection. */
export function workPlanner(db: ProjectDb, id: string): DraftPlanner | null {
  return read(db, (c) => plannerTx(c, id));
}

/**
 * The ids (oldest change first) of the Requests whose draft waits for a plan
 * review at `now`, or only `only` when it does. A draft waits when plans are
 * approved by a reviewer (`plan_approval` is `auto`), a person has nothing
 * pending on the Request, it is not being cancelled or held by a group, and
 * no review of this spec revision is running (its lease unexpired) or done.
 * A draft whose returns used up `plan_review_rounds`, or whose reviews failed
 * or expired MAX_FAILURES times, waits for a person instead.
 */
export function awaitingReviewIds(c: Database, now: number, only: string | null): string[] {
  return [...awaitingPlanIds(c, now, only), ...awaitingQuestionIds(c, now, only)];
}

function awaitingPlanIds(c: Database, now: number, only: string | null): string[] {
  if (effectivePlanApprovalTx(c) !== "auto") return [];
  return c
    .query<{ id: string; spec: number }, [number, string | null]>(
      `SELECT r.id AS id, r.spec_rev AS spec FROM work_requests r JOIN work_shapes s ON s.request_id=r.id
         WHERE r.state='shaping' AND s.status='draft' AND r.spec_rev>0
           AND r.cancel_pending=0 AND r.approval<>'pending' AND (?2 IS NULL OR r.id=?2)
           AND NOT EXISTS(SELECT 1 FROM work_plan_reviews p WHERE p.request_id=r.id
             AND p.spec_rev=r.spec_rev AND p.input='plan'
             AND (p.state='done' OR (p.state='running' AND p.lease_until>?1)))
         ORDER BY r.updated_at, r.id`,
    )
    .all(now, only)
    .filter(({ id, spec }) => reviewHeld(c, id, spec) === null && heldByGroupTx(c, id) === null)
    .map(({ id }) => id)
    .filter((id) => plannerTx(c, id) !== null);
}
