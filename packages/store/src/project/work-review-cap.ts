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
import { review } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { queueEdit } from "./queue-control.ts";
import { followUpTx } from "./review-followup.ts";
import { effectiveTx } from "./settings.ts";
import { atRev, type By, changedTx, logTx, type Ticket, ticketTx } from "./work.ts";
import { blocked } from "./work-comments.ts";
import { carriesProof, inbound, outbound } from "./work-delegate.ts";
import { retireIntent } from "./work-review.ts";
import { conflictUnavailable } from "./work-run-end.ts";
import type { VerdictOutcome } from "./work-run-route.ts";
import { rule, senderTx } from "./work-sender.ts";

export const reviewRoundsMaxTx = (c: Database): number => effectiveTx(c, "max_review_rounds");
export const workReviewRoundsMax = (db: ProjectDb): number => read(db, reviewRoundsMaxTx);

export function countReviewTx(c: Database, id: string): number {
  return (
    c
      .query<{ review_rounds: number }, [string]>(
        "UPDATE work_tickets SET review_rounds=review_rounds+1 WHERE id=?1 RETURNING review_rounds",
      )
      .get(id)?.review_rounds ?? 0
  );
}

/** Only current, severity-validated findings can qualify a return for automatic acceptance. */
export function reviewFindings(raw: string, outcome: VerdictOutcome) {
  // Internal callers also use historical plain-text verdicts. A text return is treated as critical.
  const v = raw.trimStart().startsWith("{") ? review.storedVerdict(raw) : null;
  const parsed = review.Verdict.safeParse(v);
  if (raw.trimStart().startsWith("{") && !parsed.success) {
    throw new StoreError({
      kind: "invalid",
      message: "Each finding needs a valid review severity.",
    });
  }
  const critical = !parsed.success
    ? outcome === "not_met"
    : parsed.data.criteria.some((c) => c.outcome === "not_met") ||
      parsed.data.findings.some((f) => f.severity === "critical");
  const findings = parsed.success ? parsed.data.findings : [];
  const observations = parsed.success ? (parsed.data.observations ?? []) : [];
  return {
    critical,
    minorReturn:
      outcome === "not_met" &&
      !critical &&
      findings.some(review.findingBlocks) &&
      parsed.success &&
      parsed.data.criteria.every((c) => c.outcome === "met"),
    minor: [...findings.filter((f) => f.severity === "minor"), ...observations].map(
      review.findingText,
    ),
    observations: [...findings.filter((f) => !review.findingBlocks(f)), ...observations].map(
      review.findingText,
    ),
  };
}

export function rememberMinorTx(
  c: Database,
  ticket: string,
  observations: readonly string[],
): void {
  const insert = c.query("INSERT OR IGNORE INTO work_review_minor_findings VALUES (?1,?2)");
  for (const observation of observations) insert.run(ticket, observation);
}

export function publishMinorTx(
  db: ProjectDb,
  c: Database,
  t: Ticket,
  actor: string,
  at: number,
  observations?: readonly string[],
): void {
  const entries =
    observations ??
    c
      .query<{ observation: string }, [string]>(
        "SELECT observation FROM work_review_minor_findings WHERE ticket_id=?1 ORDER BY rowid",
      )
      .all(t.id)
      .map((row) => row.observation);
  for (const observation of entries) {
    followUpTx(
      db,
      c,
      {
        key: `review-cap:${t.id}`,
        label: `${t.code}#${t.n}`,
        request: t.request_id,
        chat: t.chat_id,
        profile: t.profile,
        ticket: t.id,
        single: true,
      },
      observation,
      actor,
      at,
    );
  }
}

/** A green fix following a capped minor return takes the ordinary Accepted → Queue path. */
export function acceptCappedFixTx(
  c: Database,
  t: Ticket,
  candidate: string,
  facts: string | null,
  at: number,
): string | null {
  if (t.review_rounds < reviewRoundsMaxTx(c) || conflictUnavailable(c, facts) || blocked(c, t.id))
    return null;
  const allowed = c
    .query<{ review_cap_fix: number }, [string]>(
      "SELECT review_cap_fix FROM work_tickets WHERE id=?1",
    )
    .get(t.id)?.review_cap_fix;
  if (!allowed || inbound(c, t.request_id) !== null) return null;
  const delegation = outbound(c, t.id);
  if (delegation !== null && carriesProof(delegation)) return null;
  const note =
    "Accepted the green fix after the review round limit. Minor findings have a follow-up.";
  retireIntent(c, t, at);
  c.query(`UPDATE work_tickets SET state='accepted', waits=NULL, holder=NULL, failed_runs=0,
    failed_reviews=0, escalated=0, review_returns=0, fix_round=0, queue_hold=0,
    review_cap_fix=0, candidate_id=?2, accepted_candidate_id=?2, fix_source_id=NULL,
    note=?3, rev=rev+1, updated_at=?4 WHERE id=?1`).run(t.id, candidate, note, at);
  return note;
}

export const canResetReviewRounds = (t: Ticket): boolean =>
  t.review_rounds > 0 && t.holder === null && t.waits !== "lead";

export const canKeepDoneAfterReview = (t: Ticket): boolean =>
  t.state === "done" && t.waits === "person";

function humanReviewTicketTx(tx: Database, db: ProjectDb, id: string, ifRev: number, by: By) {
  const t = ticketTx(tx, id);
  if (t === null) throw new StoreError({ kind: "not_found" });
  if (
    tx
      .query("SELECT 1 FROM principals WHERE id=?1 AND kind='human' AND removed_at IS NULL")
      .get(by.actor) === null
  )
    throw new StoreError({ kind: "forbidden" });
  senderTx(tx, db.projectId, t.chat_id, by, t.request_seq);
  atRev(t.rev, ifRev);
  return t;
}

/** A person resolves a capped review decision on a landed Ticket by keeping it Done. */
export function workKeepDoneAfterReview(
  db: ProjectDb,
  id: string,
  ifRev: number,
  asked: By,
): Ticket {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const by = { ...asked, role: null, now: now(db) };
      const t = humanReviewTicketTx(tx, db, id, ifRev, by);
      if (!canKeepDoneAfterReview(t)) throw rule("The Done Ticket is not waiting for a decision.");
      const rev = t.rev + 1;
      const note = "A person kept the Ticket Done after review.";
      tx.query(
        "UPDATE work_tickets SET waits=NULL, note=?2, rev=?3, updated_at=?4 WHERE id=?1",
      ).run(id, note, rev, by.now);
      logTx(
        tx,
        "ticket",
        id,
        rev,
        "review_keep_done",
        by.actor,
        ["done", "done"],
        note,
        null,
        by.now,
      );
      changedTx(tx, "ticket", id, t.chat_id, t.state, rev, by.now);
      return ticketTx(tx, id) ?? t;
    }),
  );
}

export function workResetReviewRounds(db: ProjectDb, id: string, ifRev: number, asked: By): Ticket {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const by = { ...asked, role: null, now: now(db) };
      const t = humanReviewTicketTx(tx, db, id, ifRev, by);
      if (t.review_rounds === 0) return t;
      if (!canResetReviewRounds(t)) throw rule("Wait for the active Run before resetting reviews.");
      queueEdit(tx, t, false);
      tx.query(
        "UPDATE work_tickets SET review_rounds=0, review_cap_fix=0,rev=rev+1,updated_at=?2 WHERE id=?1",
      ).run(id, by.now);
      tx.query("UPDATE work_dispatch SET ticket_rev=?2 WHERE ticket_id=?1 AND state='open'").run(
        id,
        t.rev + 1,
      );
      logTx(
        tx,
        "ticket",
        id,
        t.rev + 1,
        "review_rounds_reset",
        by.actor,
        [t.state, t.state],
        `Reset ${t.review_rounds} completed review rounds.`,
        null,
        by.now,
      );
      changedTx(tx, "ticket", id, t.chat_id, t.state, t.rev + 1, by.now);
      return ticketTx(tx, id) ?? t;
    }),
  );
}
