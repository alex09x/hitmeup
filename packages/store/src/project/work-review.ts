/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Review candidates, review retries and fix rounds (hitmeup-store
// project/work_review.rs and work_review/end.rs): how a build's end settles
// its Ticket, which result a review checks, who may review it, and how a
// review's verdict moves the Ticket.

import type { Database } from "bun:sqlite";
import { leadReason, refusal } from "@hitmeup/proto";
import { read } from "../conn.ts";
import { isKind, StoreError } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import { conflictToLeadTx, NEEDS_CONFLICT_REVIEW } from "./lead-conflict.ts";
import type { LeadCause } from "./lead-core.ts";
import { routeToLeadTx } from "./lead-route.ts";
import { type Ticket, ticketTx } from "./work.ts";
import { alreadyDone, alreadyDoneTx, notConfirmed, rebaseTx } from "./work-already-done.ts";
import { carriesProof, inbound, outbound, part, retryPurpose } from "./work-delegate.ts";
import { openTx } from "./work-dispatch.ts";
import { cannotCheckNote, lackOf, STRONGER_FAILED, toPersonTx } from "./work-escalation.ts";
import { limitTx } from "./work-fix-rounds.ts";
import { rebaseFailedTx } from "./work-rebase.ts";
import { resubmit } from "./work-resubmit.ts";
import { leadReviewTx } from "./work-review-lead.ts";
import { ROLE_REVIEWER } from "./work-run-assignment.ts";
import { conflictUnavailable, MAX_FAILED } from "./work-run-end.ts";
import type { End, VerdictOutcome } from "./work-run-route.ts";
import { type Run, runTx } from "./work-runs.ts";
import { rule, senderTx } from "./work-sender.ts";
import { type Runner, runnerTx } from "./work-setup.ts";

const gone = () => new StoreError({ kind: "run_gone" });

/** End the Ticket's open or claimed intent. */
export function retireIntent(c: Database, t: Ticket, now: number): void {
  c.query(
    "UPDATE work_dispatch SET state='retired', ended_at=?2 WHERE ticket_id=?1 AND state IN ('open','claimed')",
  ).run(t.id, now);
}

/** The note of a Ticket that waits for the lead after MAX_FAILED failed Runs in a row. */
export const leadNote = () =>
  `${MAX_FAILED} Runs in a row with no green result: it waits for the lead.`;

/**
 * Settle a build's end: Review when green (it waits for a person), else Ready
 * again (counted when `count`); after MAX_FAILED failed Runs in a row it waits
 * for the lead, with a note. Whether it waits.
 */
export function settleBuild(
  c: Database,
  t: Ticket,
  green: boolean,
  count: boolean,
  now: number,
  leadNow: string | undefined = undefined,
): [string, boolean] {
  retireIntent(c, t, now);
  let failed = green ? 0 : t.failed_runs + Number(count);
  if (!green && leadNow !== undefined) failed = MAX_FAILED;
  const state = green ? "review" : "ready";
  const lead = !green && failed >= MAX_FAILED;
  const waits = green || lead;
  let who: string | null = null;
  if (green) who = "person";
  else if (lead) who = "lead";
  c.query(
    `UPDATE work_tickets SET state=?2, waits=?3, holder=NULL, failed_runs=?4,
           rev=rev+1, updated_at=?5, note=CASE WHEN ?6 THEN ?7 ELSE note END WHERE id=?1`,
  ).run(t.id, state, who, failed, now, lead ? 1 : 0, leadNow ?? leadNote());
  if (!waits) openTx(c, t.id, t.rev + 1, retryPurpose(c, t, t.purpose), now);
  return [state, waits];
}

/** Whether a person may accept the current artifact (or a wholly manual Ticket). */
export function workAcceptsCandidate(db: ProjectDb, ticket: Ticket): boolean {
  return read(db, (c) => ticket.fence === 0 || candidateTx(c, ticket) !== null);
}

/** The newest verdict on `candidate` of Ticket `ticket`. */
export function workReviewFeedback(
  db: ProjectDb,
  ticket: string,
  candidate: string | null,
): string | null {
  return read(
    db,
    (c) =>
      c
        .query<{ v: string }, [string, string | null]>(
          `SELECT verdict AS v FROM work_runs WHERE ticket_id=?1 AND candidate_id=?2
                   AND state='done' AND verdict IS NOT NULL ORDER BY fence DESC LIMIT 1`,
        )
        .get(ticket, candidate)?.v ?? null,
  );
}

/** The Ticket's candidate build, while it still matches the Ticket's inputs. */
export function candidateTx(c: Database, t: Ticket): Run | null {
  return t.candidate_id === null ? null : candidateRunTx(c, t, t.candidate_id);
}

/** Build `id` of Ticket `t`, while it fits the Ticket's inputs (the fit rules of a candidate). */
export function candidateRunTx(c: Database, t: Ticket, id: string): Run | null {
  const r = runTx(c, id);
  const fits =
    r !== null &&
    r.ticket_id === t.id &&
    r.state === "done" &&
    r.purpose !== "review" &&
    r.criteria_rev === t.criteria_rev &&
    t.profile === r.profile &&
    r.head_sha !== null &&
    r.base_sha !== null &&
    // An already-done build has no branch: base and head are the main head it checked.
    (r.ref_name !== null || alreadyDone(r));
  return fits ? r : null;
}

/** The candidate a person accepts by hand (none for a Ticket moved only by hand). */
export function manualCandidate(c: Database, t: Ticket): string | null {
  const run = candidateTx(c, t);
  if (run !== null) return run.id;
  // A Ticket that was moved by hand can still be accepted by hand.
  if (t.fence === 0) return null;
  throw rule("A build with the current inputs is needed before you can accept this Ticket.");
}

/** Whether `reviewer` may review `build`: another agent, of another model family (or a build that verifies). */
export function independent(build: Run, reviewer: Runner): boolean {
  if (build.agent_id === reviewer.agent_id) return false;
  if (build.purpose === "verify") return true;
  return build.family !== null && reviewer.family !== null && build.family !== reviewer.family;
}

/** Whether some enrolled reviewer may review `build` of `t` now. */
export function hasReviewer(
  c: Database,
  project: string,
  t: Ticket,
  build: Run,
  now: number,
): boolean {
  if (build.family === null && build.purpose !== "verify") return false;
  const rows = c
    .query<{ agent_id: string; device_id: string }, [string | null, string, number]>(
      `SELECT r.agent_id AS agent_id, r.device_id AS device_id FROM work_runners r
         JOIN functional_roles f ON f.principal_id=r.agent_id AND f.role='reviewer'
         WHERE r.revoked_at IS NULL AND (r.family<>?1 OR ?3 OR EXISTS (
           SELECT 1 FROM worker_team_grants g WHERE g.device_id=r.device_id AND g.role='reviewer' AND g.retired_at IS NULL
         )) AND r.agent_id<>?2`,
    )
    .all(build.family, build.agent_id, build.purpose === "verify" ? 1 : 0);
  for (const { agent_id: agent, device_id: device } of rows) {
    if (runnerTx(c, agent, device) === null) continue;
    try {
      senderTx(c, project, t.chat_id, { actor: agent, role: ROLE_REVIEWER, now }, t.request_seq);
      return true;
    } catch (e) {
      if (!isKind(e, "forbidden")) throw e;
    }
  }
  return false;
}

/** A green build is the Ticket's candidate; a review opens when one may happen. Whether the Ticket waits for a person. */
export function buildReady(
  c: Database,
  project: string,
  t: Ticket,
  build: Run,
  facts: string | null,
  now: number,
): boolean {
  const unavailable = conflictUnavailable(c, facts);
  const ready =
    !unavailable && inbound(c, t.request_id) === null && hasReviewer(c, project, t, build, now);
  const waits = !ready && part(c, t.id) === null;
  if (build.rebase === 1 && !unavailable) {
    const cur = c
      .query<{ note: string | null }, [string]>("SELECT note FROM work_tickets WHERE id=?1")
      .get(t.id);
    const done = `The rebase Run ${build.id.slice(0, 8)} resolved the conflict with the base.`;
    c.query("UPDATE work_tickets SET note=?2 WHERE id=?1").run(
      t.id,
      cur?.note ? `${cur.note} ${done}` : done,
    );
  }
  c.query(
    `UPDATE work_tickets SET candidate_id=?2, fix_source_id=NULL, accepted_candidate_id=NULL, failed_reviews=0,
           waits=?3, note=coalesce(?4,note) WHERE id=?1`,
  ).run(t.id, build.id, waits ? "person" : null, unavailable ? NEEDS_CONFLICT_REVIEW : null);
  if (ready) openTx(c, t.id, t.rev + 1, "review", now);
  // A resolved conflict that cannot be checked goes to the lead before any person.
  if (unavailable && waits) conflictToLeadTx(c, project, t, build.agent_id, now);
  return waits;
}

/** What a review's end does to its Ticket: its state, whether it waits for a person, and the note. */
function decide(
  c: Database,
  project: string,
  t: Ticket,
  build: Run,
  verdict: VerdictOutcome | null,
  failed: number,
  now: number,
): [string, boolean, string | null, number, string, LeadCause?] {
  const out = outbound(c, t.id);
  if ((verdict === "met" || verdict === "not_met") && out !== null && carriesProof(out)) {
    return [
      "review",
      true,
      null,
      t.fix_round,
      "A person at the origin decides on this delegated candidate.",
    ];
  }
  if (conflictUnavailable(c, build.facts))
    return ["review", true, null, t.fix_round, NEEDS_CONFLICT_REVIEW, "cannot_check"];
  // A review that passes ends the run of failed reviews: the count starts again.
  if (verdict === "met") return ["accepted", false, null, 0, "Accepted this checked candidate."];
  if (verdict === "not_met") {
    const limit = limitTx(c);
    const count =
      c
        .query<{ review_returns: number }, [string]>(
          "UPDATE work_tickets SET review_returns=review_returns+1 WHERE id=?1 RETURNING review_returns",
        )
        .get(t.id)?.review_returns ?? 1;
    // Only completed reviews count here. A person or the Queue can also open fix rounds.
    if (count <= limit && !t.escalated)
      return ["ready", false, "fix", Math.min(t.fix_round + 1, limit), "Ready for another fix."];
    const note = t.escalated
      ? STRONGER_FAILED
      : `The review return limit was reached after ${count} returns. A lead decision is needed.`;
    return ["review", true, null, t.fix_round, note, "stronger_failed"];
  }
  if (verdict === "cannot_check") {
    const note = "A person checks the remaining criteria.";
    return ["review", true, null, t.fix_round, note, "cannot_check"];
  }
  if (failed >= MAX_FAILED)
    return ["review", true, null, t.fix_round, "Three review Runs failed. A person decides."];
  if (!hasReviewer(c, project, t, build, now)) {
    return [
      "review",
      true,
      null,
      t.fix_round,
      "No independent reviewer is enrolled. A person reviews.",
    ];
  }
  return ["review", false, "review", t.fix_round, "Ready for another review."];
}

/** Settle a review's end on its Ticket: the state, whether it waits for a person, and the note. */
export function settle(
  c: Database,
  project: string,
  t: Ticket,
  review: Run,
  verdict: VerdictOutcome | null,
  count: boolean,
  now: number,
  verdictText: string | null = null,
): [string, boolean, string] {
  const build = candidateTx(c, t);
  if (build === null) throw gone();
  if (review.candidate_id !== build.id) throw gone();
  const failed = verdict !== null ? 0 : t.failed_reviews + Number(count);
  const [state, waits, given, fixRounds, decided, cause] = decide(
    c,
    project,
    t,
    build,
    verdict,
    failed,
    now,
  );
  // An already-done claim the review did not confirm: a plain build again (no commit to fix).
  const plain = alreadyDone(build) && state === "ready";
  const next = plain ? "build" : given;
  const rounds = plain ? t.fix_round : fixRounds;
  // Retain unverified criteria for the fix or person deciding a returned ticket.
  const returned = plain ? notConfirmed(verdictText) : decided;
  const note = verdict === "not_met" ? returned + cannotCheckNote(verdictText) : decided;
  retireIntent(c, t, now);
  c.query(
    `UPDATE work_tickets SET state=?2, waits=?3, holder=NULL, failed_reviews=?4,
           escalated=CASE WHEN ?2='accepted' THEN 0 ELSE escalated END,
           review_returns=CASE WHEN ?2='accepted' THEN 0 ELSE review_returns END,
           fix_round=?5, purpose=CASE WHEN ?2='ready' THEN ?9 ELSE purpose END,
           fix_source_id=CASE WHEN ?2='ready' THEN (CASE WHEN ?9='fix' THEN candidate_id END)
             ELSE fix_source_id END,
           candidate_id=CASE WHEN ?2='ready' THEN NULL ELSE candidate_id END,
           accepted_candidate_id=?6, rev=rev+1, updated_at=?7, note=?8,
           queue_hold=CASE WHEN ?2='accepted' THEN 0 ELSE queue_hold END,
           failed_runs=CASE WHEN ?2='ready' THEN 0 ELSE failed_runs END WHERE id=?1`,
  ).run(
    t.id,
    state,
    waits ? "person" : null,
    failed,
    rounds,
    state === "accepted" ? build.id : null,
    now,
    note,
    plain ? "build" : "fix",
  );
  if (next !== null) openTx(c, t.id, t.rev + 1, next, now);
  // An unavailable base diff of a resolved conflict: the lead first, a person only when its rounds are used.
  if (cause === "cannot_check" && conflictUnavailable(c, build.facts)) {
    conflictToLeadTx(c, project, t, review.agent_id, now);
    const leadNote = ticketTx(c, t.id)?.note ?? decided;
    return [state, true, `${leadNote} Review failures: ${failed}. Fix rounds used: ${rounds}.`];
  }
  // Reviews could not settle it: the lead decides when lead rounds remain and an agent can take the role.
  if (cause !== undefined && routeToLeadTx(c, project, t, cause, review.agent_id, now)) {
    const leadNote = ticketTx(c, t.id)?.note ?? decided;
    return [state, true, `${leadNote} Review failures: ${failed}. Fix rounds used: ${rounds}.`];
  }
  return [
    state,
    waits,
    waits ? `${note} Review failures: ${failed}. Fix rounds used: ${rounds}.` : note,
  ];
}

/** What a Run's end did: the Ticket's state, whether it waits for a person, the note to add, and the verdict kept. */
export type Finished = [state: string, waits: boolean, note: string | null, verdict: string | null];

/** A Run's end on its Ticket (work_review/end.rs). */
export function finishReview(
  tx: Database,
  project: string,
  t: Ticket,
  run: Run,
  end: End,
  green: boolean,
  now: number,
): Finished {
  // A Run no agent could take is not a failure of the Ticket.
  const count = !(end.kind === "failed" && refusal(end.why) !== undefined);
  if (end.kind === "unchanged") return resubmit(tx, project, t, run, end, now);
  if (end.kind === "already_done") return alreadyDoneTx(tx, project, t, run, now);
  if (run.purpose !== "review") {
    if (end.kind === "review") throw rule("A build cannot give a review verdict.");
    // An escalated build found no stronger agent: a person decides, with that reason.
    const lack = lackOf(t, run, end);
    if (lack !== undefined) return toPersonTx(tx, project, t, run.agent_id, lack, now);
    const facts = end.kind === "result" ? end.facts : null;
    const unavailable =
      run.purpose !== "verify" &&
      inbound(tx, t.request_id) === null &&
      conflictUnavailable(tx, facts);
    // A Run whose earlier result cannot be fetched sends its Ticket to the lead after this one failure.
    const leadWhy = end.kind === "failed" ? leadReason(end.why) : undefined;
    const [state, settled] = settleBuild(tx, t, green || unavailable, count, now, leadWhy);
    const waits = green || unavailable ? buildReady(tx, project, t, run, facts, now) : settled;
    // A rebase Run that did not resolve the conflict: the next Run is a counted fix.
    if (run.rebase === 1 && !green && !unavailable && !settled)
      return [...rebaseFailedTx(tx, t, run, now), null];
    const note = unavailable ? (ticketTx(tx, t.id)?.note ?? NEEDS_CONFLICT_REVIEW) : null;
    return [state, waits, note, null];
  }
  if (end.kind === "result") throw rule("A review cannot publish a build.");
  const lead = end.kind === "failed" ? leadReason(end.why) : undefined;
  if (lead !== undefined) return leadReviewTx(tx, t, lead, now);
  let outcome: VerdictOutcome | null = null;
  let verdict: string | null = null;
  let moved: string | null = null;
  if (end.kind === "review") {
    const build = candidateTx(tx, t);
    if (build === null) throw gone();
    if (t.rev !== run.ticket_rev || build.id !== end.candidate) throw gone();
    // Only an already-done candidate checked on a newer main head may differ (it moves there).
    if (build.base_sha !== end.base_sha || build.head_sha !== end.head_sha)
      moved = rebaseTx(tx, t, run, build, end);
    // A verdict on an already-done claim holds at the head it was checked at: kept with the review.
    if (alreadyDone(build))
      tx.query("UPDATE work_runs SET checked_sha=?2 WHERE id=?1").run(run.id, end.head_sha);
    outcome = end.outcome;
    verdict = end.verdict;
  }
  const [state, waits, note] = settle(tx, project, t, run, outcome, count, now, verdict);
  return [state, waits, moved === null ? note : `${moved} ${note}`, verdict];
}
