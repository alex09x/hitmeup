/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Plan review Runs: a reviewer agent of another model family reads the draft
// plan of a Request (one spec revision) and judges it. This file holds the
// Requests that wait for such a review, the claim, the renewal and the
// expiry of a review Run (the patterns of work-shape-attempts.ts); its end
// and what it does to the Request come with the Shape Run's end. Nothing new
// is claimed while the project is paused (pause.ts).

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { isKind, StoreError } from "../error.ts";
import { sameBytes } from "../ops.ts";
import { immediate, transaction } from "../tx.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { projectPauseTx } from "./pause.ts";
import { heldByGroupTx } from "./request-groups-order.ts";
import { effectivePlanApprovalTx } from "./settings.ts";
import { atRev, type By, type Request, requestTx } from "./work.ts";
import { expireLead } from "./work-plan-lead.ts";
import { lostReviews, noteLost, reviewHeld } from "./work-plan-review-limits.ts";
import { ROLE_REVIEWER } from "./work-run-assignment.ts";
import { deviceTx } from "./work-runs.ts";
import { rule, senderTx } from "./work-sender.ts";
import { runnerTx } from "./work-setup.ts";
import { getShape, type Shape } from "./work-shape.ts";
import { LEASE_MS } from "./work-shape-attempts.ts";
import {
  awaitingQuestionIds,
  expireQuestionRuns,
  type Line,
  questionPlannerTx,
  REVIEW,
} from "./work-shape-qreview.ts";
import { independent } from "./work-shape-qreviewer.ts";

export { LEASE_MS as PLAN_REVIEW_LEASE_MS };

export interface PlanReview {
  id: string;
  request_id: string;
  spec_rev: number;
  /** The review's number among the Request's reviews: 1 for the first. */
  round: number;
  /** What the Run reads: the draft `plan`, the `questions` of the planner's round, or the `lead` round. */
  input: string;
  /** `open` is a lead round no coordinator holds yet. */
  state: string;
  /** Null for an open lead round. */
  agent_id: string | null;
  device_id: string;
  family: string;
  lease_until: number;
  /** The Request's revision the Run was claimed at. */
  fence: number;
  verdict: string | null;
  reason: string | null;
  question: string | null;
  created_at: number;
  ended_at: number | null;
  /** The times a lead round was lost (lease ended or end failed). */
  lost: number;
}

/** What a claim hands the reviewer: the Run and the Request and draft it judges. */
export interface ClaimedPlanReview {
  review: PlanReview;
  request: Request;
  shape: Shape;
}

export interface PlanReviewClaim {
  id: string;
  key: string;
  digest: Uint8Array;
  session: string;
}

/** The agent and model family of the Shape Run that wrote the current draft. */
export interface Planner {
  agent_id: string;
  family: string | null;
}

const gone = () => new StoreError({ kind: "run_gone" });
const forbidden = () => new StoreError({ kind: "forbidden" });

const COLUMNS = `id,request_id,spec_rev,round,input,state,agent_id,device_id,family,lease_until,fence,
  verdict,reason,question,created_at,ended_at,lost`;

export function findPlanReview(c: Database, id: string): PlanReview | null {
  return c
    .query<PlanReview, [string]>(`SELECT ${COLUMNS} FROM work_plan_reviews WHERE id=?1`)
    .get(id);
}

export function workPlanReview(db: ProjectDb, id: string): PlanReview | null {
  return read(db, (c) => findPlanReview(c, id));
}

/** The planner of Request `id`'s latest draft: its newest Shape Run that ended with one. */
export function plannerTx(c: Database, id: string): Planner | null {
  return c
    .query<Planner, [string]>(
      `SELECT h.agent_id AS agent_id, s.family AS family FROM work_shape_runs h
         LEFT JOIN work_sources s ON s.run_id=h.id
         WHERE h.request_id=?1 AND h.state='done' AND h.outcome->>'shape'='draft'
         ORDER BY h.request_rev DESC LIMIT 1`,
    )
    .get(id);
}

/** `plannerTx` for a caller that holds a ProjectDb, not a connection. */
export function workPlanner(db: ProjectDb, id: string): Planner | null {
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
function awaitingIds(c: Database, now: number, only: string | null): string[] {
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

/** The Requests whose draft plan or question round waits for a review now, the oldest change first. */
export function workPlanReviewPending(db: ProjectDb): Request[] {
  const now = clock(db);
  return read(db, (c) =>
    awaitingIds(c, now, null)
      .flatMap((id) => requestTx(c, id) ?? [])
      .sort((a, b) => a.updated_at - b.updated_at || (a.id < b.id ? -1 : 1)),
  );
}

/** The reviewer `by` holds a live session of an enrolled device with the reviewer role: its device. */
function reviewerDevice(c: Database, by: By, session: string): string {
  const device = deviceTx(c, by.actor, session, by.now);
  const role = c
    .query<{ x: number }, [string, string]>(
      "SELECT EXISTS(SELECT 1 FROM functional_roles WHERE principal_id=?1 AND role=?2) AS x",
    )
    .get(by.actor, ROLE_REVIEWER)?.x;
  if (device === null || role !== 1 || runnerTx(c, by.actor, device) === null) throw forbidden();
  return device;
}

/** `by` may act as a reviewer on the board item of Request `r`. */
function authorized(c: Database, db: ProjectDb, r: Request, by: By): void {
  senderTx(c, db.projectId, r.chat_id, { ...by, role: ROLE_REVIEWER }, r.created_seq);
}

/** A refusal of the reviewer's right: the Run is lost. */
function lost<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (isKind(e, "forbidden") || isKind(e, "work_rule")) throw gone();
    throw e;
  }
}

/** The Request of review `run` while the Run is live at fence `fence`, held by the caller's device. */
export function livePlanReview(
  c: Database,
  db: ProjectDb,
  run: PlanReview,
  fence: number,
  by: By,
  session: string,
): Request {
  if (
    run.input === "lead" ||
    run.agent_id !== by.actor ||
    deviceTx(c, by.actor, session, by.now) !== run.device_id
  )
    throw gone();
  const r = requestTx(c, run.request_id);
  if (r === null) throw gone();
  if (
    fence !== run.fence ||
    run.state !== "running" ||
    run.lease_until <= by.now ||
    r.rev !== fence ||
    r.state !== "shaping" ||
    r.cancel_pending ||
    r.spec_rev !== run.spec_rev ||
    getShape(c, r.id)?.status !== (run.input === "questions" ? REVIEW : "draft") ||
    effectivePlanApprovalTx(c) !== "auto"
  ) {
    throw gone();
  }
  lost(() => reviewerDevice(c, by, session));
  lost(() => authorized(c, db, r, by));
  return r;
}

export function snapshot(c: Database, review: PlanReview, request: Request): ClaimedPlanReview {
  const shape = getShape(c, request.id);
  if (shape === null) throw gone();
  return { review, request, shape };
}

function replay(
  c: Database,
  db: ProjectDb,
  by: By,
  session: string,
  key: string,
  digest: Uint8Array,
): ClaimedPlanReview | null {
  const device = deviceTx(c, by.actor, session, by.now);
  if (device === null) throw forbidden();
  const saved = c
    .query<{ id: string; claim_digest: Uint8Array }, [string, string]>(
      "SELECT id,claim_digest FROM work_plan_reviews WHERE device_id=?1 AND claim_key=?2",
    )
    .get(device, key);
  if (saved === null) return null;
  if (!sameBytes(saved.claim_digest, digest)) {
    throw new StoreError({ kind: "idempotency_key_reused" });
  }
  const run = findPlanReview(c, saved.id);
  if (run === null) throw gone();
  return snapshot(c, run, livePlanReview(c, db, run, run.fence, by, session));
}

/** Expire the running reviews of Request `request` whose lease ended by `now`. */
function expireLapsed(db: ProjectDb, c: Database, request: string, by: By): void {
  const spec = requestTx(c, request)?.spec_rev ?? 0;
  const before = lostReviews(c, request, spec);
  c.query(
    `UPDATE work_plan_reviews SET state='expired', ended_at=?2
       WHERE request_id=?1 AND state='running' AND input='plan' AND lease_until<=?2`,
  ).run(request, by.now);
  noteLost(c, request, before, by);
  expireQuestionRuns(db, c, request, by, null);
}

/** Replay of the claim `key`, when the same claim was made before. */
export function workPlanReviewClaimAgain(
  db: ProjectDb,
  by: By,
  session: string,
  key: string,
  digest: Uint8Array,
): ClaimedPlanReview | null {
  return read(db, (c) =>
    transaction(c, "DEFERRED", (tx) =>
      replay(tx, db, { ...by, now: clock(db) }, session, key, digest),
    ),
  );
}

/**
 * Claim the plan review of Request `req` (at revision `rev`) as the reviewer
 * `asked`. Null when the Request's draft is not waiting for a review (one
 * already runs, one is done, a person decides). A reviewer of the planner's
 * model family, or the planner itself, is refused with a `work_rule` error.
 */
export function workPlanReviewClaim(
  db: ProjectDb,
  req: string,
  rev: number,
  asked: By,
  ask: PlanReviewClaim,
): ClaimedPlanReview | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const by: By = { ...asked, now: clock(db) };
      const again = replay(tx, db, by, ask.session, ask.key, ask.digest);
      if (again !== null || projectPauseTx(tx) !== null) return again;
      const device = reviewerDevice(tx, by, ask.session);
      const r = requestTx(tx, req);
      if (r === null) throw new StoreError({ kind: "not_found" });
      atRev(r.rev, rev);
      expireLapsed(db, tx, r.id, by);
      if (awaitingIds(tx, by.now, r.id).length === 0) return null;
      authorized(tx, db, r, by);
      // The review reads the question round when the planner's round waits in review, else the draft.
      const input = getShape(tx, r.id)?.status === REVIEW ? "questions" : "plan";
      const planner = input === "questions" ? questionPlannerTx(tx, r.id) : plannerTx(tx, r.id);
      const runner = runnerTx(tx, by.actor, device);
      if (planner === null || runner === null) throw gone();
      if (!independent(planner, by.actor, runner.family)) {
        throw rule("A plan review goes to another agent of a different model family.");
      }
      const round = tx
        .query<{ n: number }, [string]>(
          "SELECT count(*)+1 AS n FROM work_plan_reviews WHERE request_id=?1 AND state='done'",
        )
        .get(r.id)?.n;
      tx.query(
        `INSERT INTO work_plan_reviews(id,request_id,spec_rev,round,state,agent_id,device_id,family,
                 lease_until,fence,claim_key,claim_digest,created_at,input)
           VALUES (?1,?2,?3,?4,'running',?5,?6,?7,?8,?9,?10,?11,?12,?13)`,
      ).run(
        ask.id,
        r.id,
        r.spec_rev,
        round ?? 1,
        by.actor,
        device,
        runner.family ?? "",
        by.now + LEASE_MS,
        r.rev,
        ask.key,
        ask.digest,
        by.now,
        input,
      );
      const run = findPlanReview(tx, ask.id);
      if (run === null) throw gone();
      return snapshot(tx, run, r);
    }),
  );
}

/** Keep review `id` (fence `fence`) for another lease; the time it holds until. Only its holder may. */
export function workPlanReviewRenew(
  db: ProjectDb,
  id: string,
  fence: number,
  asked: By,
  session: string,
): number {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const by: By = { ...asked, now: clock(db) };
      const run = findPlanReview(tx, id);
      if (run === null) throw gone();
      livePlanReview(tx, db, run, fence, by, session);
      const until = by.now + LEASE_MS;
      tx.query("UPDATE work_plan_reviews SET lease_until=?2 WHERE id=?1").run(id, until);
      return until;
    }),
  );
}

/** The plan reviews whose lease ended by `now`, the oldest first (64 at most). */
export function workPlanReviewOverdue(db: ProjectDb, now: number): PlanReview[] {
  return read(db, (c) =>
    c
      .query<{ id: string }, [number]>(
        `SELECT id FROM work_plan_reviews WHERE state='running' AND lease_until<=?1
           ORDER BY lease_until LIMIT 64`,
      )
      .all(now)
      .flatMap(({ id }) => findPlanReview(c, id) ?? []),
  );
}

/**
 * Expire review `id` if its lease ended; whether it did. The Request's
 * draft waits for a review again, unless this was the last of its
 * MAX_FAILURES reviews: it then waits for a person, with a journal entry.
 */
export function workPlanReviewExpire(db: ProjectDb, id: string, line: Line | null = null): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const now = clock(db);
      const run = findPlanReview(tx, id);
      if (run === null || run.state !== "running" || run.lease_until > now) return false;
      if (run.input === "lead") {
        return expireLead(tx, id, { actor: run.agent_id ?? "", role: null, now });
      }
      if (run.input === "questions") {
        expireQuestionRuns(
          db,
          tx,
          run.request_id,
          { actor: run.agent_id ?? "", role: null, now },
          line,
        );
        return true;
      }
      const before = lostReviews(tx, run.request_id, run.spec_rev);
      tx.query("UPDATE work_plan_reviews SET state='expired', ended_at=?2 WHERE id=?1").run(
        id,
        now,
      );
      noteLost(tx, run.request_id, before, { actor: run.agent_id ?? "", role: null, now });
      return true;
    }),
  );
}

/** Retire the running reviews of Request `request`: its draft changed or left review. */
export function retirePlanReviews(c: Database, request: string, now: number): void {
  c.query(
    "UPDATE work_plan_reviews SET state='retired', ended_at=?2 WHERE request_id=?1 AND state='running'",
  ).run(request, now);
}
