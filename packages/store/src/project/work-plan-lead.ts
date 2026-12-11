/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead round of a plan review. When the reviewer's returns reach
// `plan_review_rounds`, the draft no longer waits for a person: a row of
// work_plan_reviews with input 'lead' is made (whether or not a coordinator is
// online) and stays open until a coordinator claims it. A claimed round whose
// lease ends, or whose end fails, is reopened; MAX_FAILURES such losses leave
// the plan for a person. The claim, the renewal and the end are in
// work-plan-lead-run.ts and work-plan-lead-end.ts.

import type { Database } from "bun:sqlite";
import { ulid } from "@hitmeup/proto";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";
import { effectivePlanReviewRoundsTx } from "./settings.ts";
import { type By, type Request, requestTx } from "./work.ts";
import { holdForPerson } from "./work-plan-review-limits.ts";
import { getShape, MAX_FAILURES, record } from "./work-shape.ts";

/** The plan review row of a lead round; its state is `open`, `running` (claimed) or an end. */
export interface LeadRound {
  id: string;
  request_id: string;
  spec_rev: number;
  state: string;
  lost: number;
  lease_until: number;
}

/** Whether Request `id` has a lead round that is open or claimed. */
export function leadRoundLive(c: Database, id: string): boolean {
  return (
    c
      .query<{ x: number }, [string]>(
        `SELECT EXISTS(SELECT 1 FROM work_plan_reviews
           WHERE request_id=?1 AND input='lead' AND state IN ('open','running')) AS x`,
      )
      .get(id)?.x === 1
  );
}

/**
 * The returns of Request `r` reached `plan_review_rounds` (the caller checks):
 * make its lead round (once) with a journal entry that says the plan goes to the lead. No
 * coordinator is needed for the round to exist.
 */
export function ensureLeadRound(c: Database, r: Request, by: By): void {
  if (leadRoundLive(c, r.id)) return;
  const round =
    (c
      .query<{ n: number }, [string]>(
        "SELECT count(*) AS n FROM work_plan_reviews WHERE request_id=?1 AND state='done'",
      )
      .get(r.id)?.n ?? 0) + 1;
  const id = ulid();
  c.query(
    `INSERT INTO work_plan_reviews(id,request_id,spec_rev,round,state,agent_id,device_id,family,
             lease_until,fence,claim_key,claim_digest,created_at,input)
       VALUES (?1,?2,?3,?4,'open',NULL,'','',0,0,?1,x'',?5,'lead')`,
  ).run(id, r.id, r.spec_rev, round, by.now);
  record(
    c,
    r,
    r.state,
    by,
    "plan_review_lead",
    `The plan review limit was reached (${effectivePlanReviewRoundsTx(c)} returns). The lead takes the plan and decides on it.`,
    null,
  );
}

/** A remark a reviewer returned the plan with: its review round, the reviewer, the text, when. */
export interface PlanRemark {
  round: number;
  agent_id: string | null;
  remarks: string;
  at: number;
}

/** Every remark the reviews returned the plan of Request `id` with, the oldest first. */
export function workPlanRemarks(db: ProjectDb, id: string): PlanRemark[] {
  return read(db, (c) =>
    c
      .query<PlanRemark, [string]>(
        `SELECT round, agent_id, reason AS remarks, COALESCE(ended_at, created_at) AS at
           FROM work_plan_reviews
           WHERE request_id=?1 AND state='done' AND verdict='return' AND reason IS NOT NULL
           ORDER BY round, created_at, id`,
      )
      .all(id),
  );
}

/** Lead round `id` of its row, or null. */
export function findLeadRound(c: Database, id: string): LeadRound | null {
  return c
    .query<LeadRound, [string]>(
      `SELECT id,request_id,spec_rev,state,lost,lease_until FROM work_plan_reviews
         WHERE id=?1 AND input='lead'`,
    )
    .get(id);
}

/**
 * Claimed lead round `id` was lost (its lease ended, `how` is `expired`, or its
 * end failed, `how` is `failed`). The round is reopened for another lead; when
 * this was the MAX_FAILURES-th loss it ends and the plan is left for a person
 * with a journal entry. Whether the plan was left for a person.
 */
export function loseLead(
  c: Database,
  id: string,
  by: By,
  how: "expired" | "failed",
  why: string | null,
): boolean {
  const row = findLeadRound(c, id);
  if (row === null || row.state !== "running") return false;
  const lost = row.lost + 1;
  if (lost < MAX_FAILURES) {
    c.query(
      `UPDATE work_plan_reviews SET state='open', agent_id=NULL, device_id='', family='',
              lease_until=0, fence=0, claim_key=id, claim_digest=x'', lost=?2, reason=?3
         WHERE id=?1`,
    ).run(id, lost, why);
    return false;
  }
  c.query("UPDATE work_plan_reviews SET state=?2, lost=?3, reason=?4, ended_at=?5 WHERE id=?1").run(
    id,
    how,
    lost,
    why,
    by.now,
  );
  const r = requestTx(c, row.request_id);
  if (r === null || r.state !== "shaping" || r.cancel_pending) return true;
  if (getShape(c, r.id)?.status !== "draft") return true;
  holdForPerson(
    c,
    r,
    by,
    `The lead round failed or expired ${MAX_FAILURES} times. A person decides on this draft.`,
  );
  return true;
}

/** Expire claimed lead round `id` if its lease ended by `by.now`; whether it did. */
export function expireLead(c: Database, id: string, by: By): boolean {
  const row = findLeadRound(c, id);
  if (row === null || row.state !== "running" || row.lease_until > by.now) return false;
  loseLead(c, id, by, "expired", "The lead's lease ended.");
  return true;
}
