/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import type { Database } from "bun:sqlite";
import { leadReason, refusal } from "@hitmeup/proto";
import { StoreError } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import { NEEDS_CONFLICT_REVIEW } from "./lead-conflict.ts";
import { routeReviewCapTx } from "./lead-route.ts";
import { type Ticket, ticketTx } from "./work.ts";
import { alreadyDone, alreadyDoneTx, rebaseTx } from "./work-already-done.ts";
import { inbound } from "./work-delegate.ts";
import { lackOf, toPersonTx } from "./work-escalation.ts";
import { rebaseFailedTx } from "./work-rebase.ts";
import { resubmit } from "./work-resubmit.ts";
import { buildReady, candidateTx, type Finished, settle, settleBuild } from "./work-review.ts";
import {
  acceptCappedFixTx,
  countReviewTx,
  publishMinorTx,
  rememberMinorTx,
  reviewFindings,
  reviewRoundsMaxTx,
} from "./work-review-cap.ts";
import { leadReviewTx } from "./work-review-lead.ts";
import { conflictUnavailable } from "./work-run-end.ts";
import type { End } from "./work-run-route.ts";
import type { Run } from "./work-runs.ts";
import { rule } from "./work-sender.ts";

/** Settle a completed build or review, including the cumulative review budget. */
export function finishReview(
  db: ProjectDb,
  tx: Database,
  t: Ticket,
  run: Run,
  end: End,
  green: boolean,
  at: number,
  mayAccept: boolean,
): Finished {
  const project = db.projectId;
  // A Run no agent could take is not a failure of the Ticket.
  const count = !(end.kind === "failed" && refusal(end.why) !== undefined);
  if (end.kind === "unchanged") return resubmit(tx, project, t, run, end, at);
  if (end.kind === "already_done") return alreadyDoneTx(tx, project, t, run, at);
  if (run.purpose !== "review") {
    if (end.kind === "review") throw rule("A build cannot give a review verdict.");
    const lack = lackOf(t, run, end);
    if (lack !== undefined) return toPersonTx(tx, project, t, run.agent_id, lack, at);
    const facts = end.kind === "result" ? end.facts : null;
    if (green && mayAccept) {
      const accepted = acceptCappedFixTx(tx, t, run.id, facts, at);
      if (accepted !== null) return ["accepted", false, accepted, null];
    }
    const unavailable =
      run.purpose !== "verify" &&
      inbound(tx, t.request_id) === null &&
      conflictUnavailable(tx, facts);
    const leadWhy = end.kind === "failed" ? leadReason(end.why) : undefined;
    const [state, settled] = settleBuild(tx, t, green || unavailable, count, at, leadWhy);
    const waits = green || unavailable ? buildReady(tx, project, t, run, facts, at) : settled;
    if (run.rebase === 1 && !green && !unavailable && !settled)
      return [...rebaseFailedTx(tx, t, run, at), null];
    const note = unavailable ? (ticketTx(tx, t.id)?.note ?? NEEDS_CONFLICT_REVIEW) : null;
    return [state, waits, note, null];
  }
  if (end.kind === "result") throw rule("A review cannot publish a build.");
  if (end.kind !== "review") {
    const lead = end.kind === "failed" ? leadReason(end.why) : undefined;
    if (lead !== undefined) return leadReviewTx(tx, t, lead, at);
    return [...settle(tx, project, t, run, null, count, at), null];
  }
  const build = candidateTx(tx, t);
  if (build === null || t.rev !== run.ticket_rev || build.id !== end.candidate)
    throw new StoreError({ kind: "run_gone" });
  const moved =
    build.base_sha !== end.base_sha || build.head_sha !== end.head_sha
      ? rebaseTx(tx, t, run, build, end)
      : null;
  if (alreadyDone(build))
    tx.query("UPDATE work_runs SET checked_sha=?2 WHERE id=?1").run(run.id, end.head_sha);

  const findings = reviewFindings(end.verdict, end.outcome);
  const rounds = countReviewTx(tx, t.id);
  const max = reviewRoundsMaxTx(tx);
  const capped = rounds >= max;
  rememberMinorTx(tx, t.id, findings.minor);
  const by = { actor: run.agent_id, role: null, now: at };
  if (capped && findings.critical) {
    tx.query(`UPDATE work_tickets SET review_cap_fix=0, failed_reviews=0,
      review_returns=review_returns+1 WHERE id=?1`).run(t.id);
    const detail = `Review round ${rounds} of ${max} has a critical finding.`;
    const note = routeReviewCapTx(tx, t, by, true, detail);
    tx.query("UPDATE work_tickets SET rev=rev+1 WHERE id=?1").run(t.id);
    publishMinorTx(db, tx, t, by.actor, at, findings.observations);
    return ["review", true, note, end.verdict];
  }
  let outcome = findings.critical ? "not_met" : end.outcome;
  if (capped && outcome === "not_met" && !findings.minorReturn) outcome = "cannot_check";
  const [state, waits, note] = settle(
    tx,
    project,
    t,
    run,
    outcome,
    count,
    at,
    end.verdict,
    capped && findings.minorReturn,
  );
  publishMinorTx(
    db,
    tx,
    t,
    by.actor,
    at,
    capped && (state === "accepted" || (state === "ready" && findings.minorReturn))
      ? undefined
      : findings.observations,
  );
  return [state, waits, moved === null ? note : `${moved} ${note}`, end.verdict];
}
