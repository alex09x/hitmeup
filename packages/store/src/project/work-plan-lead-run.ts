/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead's claim and renewal of an open lead round of a plan review (the
// patterns of work-plan-review.ts, with the coordinator role in place of the
// reviewer role). Nothing new is claimed while the project is paused.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { isKind, StoreError } from "../error.ts";
import { sameBytes } from "../ops.ts";
import { immediate, transaction } from "../tx.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { projectPauseTx } from "./pause.ts";
import { heldByGroupTx } from "./request-groups-order.ts";
import { effectivePlanApprovalTx } from "./settings.ts";
import type { By, Request } from "./work.ts";
import { requestTx } from "./work.ts";
import { expireLead } from "./work-plan-lead.ts";
import {
  type ClaimedPlanReview,
  findPlanReview,
  type PlanReview,
  type PlanReviewClaim,
  snapshot,
} from "./work-plan-review.ts";
import { deviceTx } from "./work-runs.ts";
import { senderTx } from "./work-sender.ts";
import { runnerTx } from "./work-setup.ts";
import { getShape, ROLE } from "./work-shape.ts";
import { LEASE_MS } from "./work-shape-attempts.ts";

const gone = () => new StoreError({ kind: "run_gone" });
const forbidden = () => new StoreError({ kind: "forbidden" });

/** The lead `by` holds a live session of an enrolled device with the coordinator role: its device. */
function leadDevice(c: Database, by: By, session: string): string {
  const device = deviceTx(c, by.actor, session, by.now);
  const role = c
    .query<{ x: number }, [string, string]>(
      "SELECT EXISTS(SELECT 1 FROM functional_roles WHERE principal_id=?1 AND role=?2) AS x",
    )
    .get(by.actor, ROLE)?.x;
  if (device === null || role !== 1 || runnerTx(c, by.actor, device) === null) throw forbidden();
  return device;
}

/** A refusal of the lead's right: the Run is lost. */
function lost<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (isKind(e, "forbidden") || isKind(e, "work_rule")) throw gone();
    throw e;
  }
}

/** Whether Request `r` has a draft that a lead may take now. */
export function takable(c: Database, r: Request): boolean {
  return (
    r.state === "shaping" &&
    !r.cancel_pending &&
    r.approval !== "pending" &&
    getShape(c, r.id)?.status === "draft" &&
    effectivePlanApprovalTx(c) === "auto" &&
    heldByGroupTx(c, r.id) === null
  );
}

/** The Request of lead round `run` while the Run is live at fence `fence`, held by the caller's device. */
export function livePlanLead(
  c: Database,
  db: ProjectDb,
  run: PlanReview,
  fence: number,
  by: By,
  session: string,
): Request {
  if (
    run.input !== "lead" ||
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
    r.spec_rev !== run.spec_rev ||
    !takable(c, r)
  ) {
    throw gone();
  }
  lost(() => leadDevice(c, by, session));
  lost(() => senderTx(c, db.projectId, r.chat_id, { ...by, role: ROLE }, r.created_seq));
  return r;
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
      "SELECT id,claim_digest FROM work_plan_reviews WHERE device_id=?1 AND claim_key=?2 AND input='lead'",
    )
    .get(device, key);
  if (saved === null) return null;
  if (!sameBytes(saved.claim_digest, digest)) {
    throw new StoreError({ kind: "idempotency_key_reused" });
  }
  const run = findPlanReview(c, saved.id);
  if (run === null) throw gone();
  return snapshot(c, run, livePlanLead(c, db, run, run.fence, by, session));
}

/** Replay of the claim `key`, when the same lead claim was made before. */
export function workPlanLeadClaimAgain(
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

/** The open lead rounds whose draft waits for the lead now, the oldest first. */
export function workPlanLeadPending(db: ProjectDb): PlanReview[] {
  return read(db, (c) =>
    c
      .query<{ id: string }, []>(
        `SELECT p.id AS id FROM work_plan_reviews p WHERE p.input='lead' AND p.state='open'
           ORDER BY p.created_at, p.id`,
      )
      .all()
      .flatMap(({ id }) => {
        const run = findPlanReview(c, id);
        const r = run === null ? null : requestTx(c, run.request_id);
        return run !== null && r !== null && takable(c, r) ? [run] : [];
      }),
  );
}

/**
 * Claim lead round `id` of a plan review as the coordinator `asked`. Null when
 * the round is not open (taken, ended) or its draft does not wait for the lead
 * now (the planner is still redrafting); a round whose Request is gone from
 * Shaping is retired. A reviewer, or an agent without the coordinator role,
 * is refused (`forbidden`).
 */
export function workPlanLeadClaim(
  db: ProjectDb,
  id: string,
  asked: By,
  ask: PlanReviewClaim,
): ClaimedPlanReview | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const by: By = { ...asked, now: clock(db) };
      const again = replay(tx, db, by, ask.session, ask.key, ask.digest);
      if (again !== null || projectPauseTx(tx) !== null) return again;
      const device = leadDevice(tx, by, ask.session);
      expireLead(tx, id, by);
      const run = findPlanReview(tx, id);
      if (run === null || run.input !== "lead") throw new StoreError({ kind: "not_found" });
      if (run.state !== "open") return null;
      const r = requestTx(tx, run.request_id);
      if (r === null || r.state !== "shaping" || r.cancel_pending) {
        tx.query("UPDATE work_plan_reviews SET state='retired', ended_at=?2 WHERE id=?1").run(
          id,
          by.now,
        );
        return null;
      }
      if (!takable(tx, r)) return null;
      const runner = runnerTx(tx, by.actor, device);
      if (runner === null) throw gone();
      senderTx(tx, db.projectId, r.chat_id, { ...by, role: ROLE }, r.created_seq);
      tx.query(
        `UPDATE work_plan_reviews SET state='running', agent_id=?2, device_id=?3, family=?4,
                lease_until=?5, fence=?6, spec_rev=?7, claim_key=?8, claim_digest=?9 WHERE id=?1`,
      ).run(
        id,
        by.actor,
        device,
        runner.family ?? "",
        by.now + LEASE_MS,
        r.rev,
        r.spec_rev,
        ask.key,
        ask.digest,
      );
      const claimed = findPlanReview(tx, id);
      if (claimed === null) throw gone();
      return snapshot(tx, claimed, r);
    }),
  );
}

/** Keep lead round `id` (fence `fence`) for another lease; the time it holds until. Only its holder may. */
export function workPlanLeadRenew(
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
      livePlanLead(tx, db, run, fence, by, session);
      const until = by.now + LEASE_MS;
      tx.query("UPDATE work_plan_reviews SET lease_until=?2 WHERE id=?1").run(id, until);
      return until;
    }),
  );
}
