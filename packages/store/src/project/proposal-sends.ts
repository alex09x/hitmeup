/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Sending proposals (hitmeup-store project/proposal_sends.rs): which are due
// (a failed one waits longer each time, and at least what the owner asked,
// so a few that keep failing never starve the others), when one first went
// out, and how it ends. Only the owner's signed answer settles it as
// accepted or refused. When its link goes away or its time runs out first,
// one never sent is refused, but one that went out is `unknown`: the owner
// may have logged it, and its copy is matched when it comes.

import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import { COLS, type Outcome, type Proposal } from "./proposals.ts";

/** The first retry wait; it doubles per failed attempt. */
const RETRY_BASE_MS = 5_000;
/** The longest retry wait. */
const RETRY_MAX_MS = 3_600_000;

/** How long after failed attempt number `attempts` to try again, at least `askedMs` (the owner's Retry-After). */
export function retryWait(attempts: number, askedMs: number | null): number {
  const backoff = Math.min(RETRY_BASE_MS * 2 ** Math.min(Math.max(attempts, 0), 20), RETRY_MAX_MS);
  return Math.max(backoff, Math.min(askedMs ?? 0, RETRY_MAX_MS));
}

/** Queued proposals due at `now`, the earliest due first, at most `limit`. */
export function queuedProposals(db: ProjectDb, limit: number, now: number): Proposal[] {
  return read(db, (c) =>
    c
      .query<Proposal, [number, number]>(
        `SELECT ${COLS} FROM fed_proposals WHERE status='queued' AND next_attempt_at <= ?2
                 ORDER BY next_attempt_at, created_at, op_id LIMIT ?1`,
      )
      .all(Math.max(limit, 1), now),
  );
}

/** Note that queued proposal `opId` goes out now (before the request: from then on the owner may have it). */
export function proposalSending(db: ProjectDb, opId: string, now: number): void {
  write(db, (c) => {
    c.query(
      "UPDATE fed_proposals SET sent_at = COALESCE(sent_at, ?2) WHERE op_id=?1 AND status='queued'",
    ).run(opId, now);
  });
}

/**
 * Settle queued proposal `opId`, sent over link `linkId`, with the owner's
 * answer; false (nothing changes) unless it is still queued over that link.
 */
export function settleProposal(
  db: ProjectDb,
  opId: string,
  linkId: string,
  outcome: Outcome,
  now: number,
): boolean {
  const [status, message, gseq, reason] =
    "accepted" in outcome
      ? ["accepted", outcome.accepted.message_id, outcome.accepted.gseq, null]
      : ["refused", null, null, outcome.refused];
  return write(
    db,
    (c) =>
      c
        .query(
          `UPDATE fed_proposals SET status=?3, message_id=?4, owner_gseq=?5, reason=?6, updated_at=?7,
                   last_error=NULL
                 WHERE op_id=?1 AND link_id=?2 AND status='queued'`,
        )
        .run(opId, linkId, status, message, gseq, reason, now).changes === 1,
  );
}

const UNSETTLED = "CASE WHEN sent_at IS NULL THEN 'refused' ELSE 'unknown' END";

/** End queued proposal `opId` (of link `linkId`) without the owner's answer, because `why`: refused if it never went out, else unknown. */
export function proposalUnsettled(
  db: ProjectDb,
  opId: string,
  linkId: string,
  why: string,
  now: number,
): boolean {
  return write(
    db,
    (c) =>
      c
        .query(
          `UPDATE fed_proposals SET status = ${UNSETTLED}, reason=?3, updated_at=?4
                 WHERE op_id=?1 AND link_id=?2 AND status='queued'`,
        )
        .run(opId, linkId, why, now).changes === 1,
  );
}

/**
 * End every proposal still queued from before `before` (the owner keeps an
 * op id's answer longer than this, so none may post twice): refused if
 * never sent, else unknown. How many.
 */
export function expireProposals(db: ProjectDb, before: number, now: number): number {
  return write(
    db,
    (c) =>
      c
        .query(
          `UPDATE fed_proposals SET status = ${UNSETTLED},
                   reason = 'no answer from the owner in time', updated_at=?2
                 WHERE status='queued' AND created_at < ?1`,
        )
        .run(before, now).changes,
  );
}

/** Record a failed attempt to send queued proposal `opId` (`error`; the owner asked to wait `askedMs`): it is tried again later. */
export function proposalFailed(
  db: ProjectDb,
  opId: string,
  error: string,
  askedMs: number | null,
  now: number,
): void {
  write(db, (c) => {
    const p = c
      .query<{ attempts: number }, [string]>("SELECT attempts FROM fed_proposals WHERE op_id=?1")
      .get(opId);
    // As rusqlite's query_row: no row is a database error, not not_found.
    if (p === null) throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
    c.query(
      `UPDATE fed_proposals SET attempts = attempts + 1, last_error=?2, updated_at=?3, next_attempt_at=?4
                 WHERE op_id=?1 AND status='queued'`,
    ).run(opId, error, now, now + retryWait(p.attempts, askedMs));
  });
}
