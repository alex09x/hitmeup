/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A build that ends "already done": it changed nothing, and its evidence says
// that what the Ticket asks is already on the head of main.
//
// - The end (build Runs only): a full head sha and non-empty, bounded
//   evidence. The Run is done and no failure; the Ticket goes to Review with
//   the Run as its candidate, base = head = the given head, no branch.
// - The review is bound to one main head. It ends with base and head equal to
//   the head it checked; when main moved since, that end rebases the
//   already-done candidate (same Run, same evidence) and settles there.
// - not_met returns the Ticket to Ready as a plain build (no fix source),
//   counted by the review-return limit; met makes it accepted. Only the
//   Queue's confirm says Done (queue-already-done.ts).

import type { Database } from "bun:sqlite";
import { delegation, review } from "@hitmeup/proto";
import { StoreError } from "../error.ts";
import { type Ticket, ticketTx } from "./work.ts";
import { inbound } from "./work-delegate.ts";
import { buildReady, type Finished, retireIntent } from "./work-review.ts";
import type { End } from "./work-run-route.ts";
import type { Run } from "./work-runs.ts";
import { rule } from "./work-sender.ts";

/** The longest evidence an already-done end keeps (characters). */
export const EVIDENCE_MAX = 8000;

type AlreadyDone = Extract<End, { kind: "already_done" }>;

const gone = () => new StoreError({ kind: "run_gone" });

/** Whether Run `r` ended already done (a candidate with no commit of its own). */
export const alreadyDone = (r: Run | null): boolean => r !== null && r.already_done === 1;

/** Refuse an already-done end that Run `run` may not give, or that is malformed. */
export function checkAlreadyDone(c: Database, run: Run, end: AlreadyDone): void {
  if (run.purpose !== "build") throw rule("Only a build Run may end already done.");
  if (!delegation.sha(end.head_sha)) {
    throw new StoreError({
      kind: "invalid",
      message: "An already-done end needs the full commit id of the main head it checked.",
    });
  }
  const chars = [...end.evidence.trim()].length;
  if (chars === 0 || chars > EVIDENCE_MAX) {
    throw new StoreError({
      kind: "invalid",
      message: `An already-done end needs evidence of 1 to ${EVIDENCE_MAX} characters.`,
    });
  }
  // A delegated Request returns a commit to its origin: there is none here.
  const t = ticketTx(c, run.ticket_id);
  if (t !== null && inbound(c, t.request_id) !== null)
    throw rule("A delegated Ticket cannot end already done: its origin needs a commit.");
}

/**
 * Settle an already-done build: the Ticket goes to Review with Run `run` as
 * its candidate. Its failed Runs stay as they were: this is no failure, and
 * no green result either.
 */
export function alreadyDoneTx(
  c: Database,
  project: string,
  t: Ticket,
  run: Run,
  now: number,
): Finished {
  retireIntent(c, t, now);
  c.query(
    `UPDATE work_tickets SET state='review', waits='person', holder=NULL, rev=rev+1, updated_at=?2
       WHERE id=?1`,
  ).run(t.id, now);
  const waits = buildReady(c, project, t, run, null, now);
  return ["review", waits, null, null];
}

/**
 * A review end on candidate `build` whose base and head differ from the
 * candidate's: for an already-done candidate checked on a newer main head
 * (base = head), the candidate moves to that head in this transaction (same
 * Run, same evidence); the note for the thread. Anything else is `run_gone`.
 */
export function rebaseTx(
  c: Database,
  t: Ticket,
  reviewRun: Run,
  build: Run,
  end: { base_sha: string; head_sha: string },
): string {
  const ok =
    alreadyDone(build) &&
    reviewRun.candidate_id === build.id &&
    reviewRun.ticket_rev === t.rev &&
    end.base_sha === end.head_sha &&
    delegation.sha(end.head_sha);
  if (!ok) throw gone();
  c.query("UPDATE work_runs SET base_sha=?2, head_sha=?2 WHERE id=?1").run(build.id, end.head_sha);
  return `Checked on a newer main head: the candidate moved from ${build.head_sha} to ${end.head_sha}.`;
}

/** The reviewer's reasons in verdict `text`: the criteria not met and the findings, as one note. */
export function reviewerNote(text: string | null): string {
  const v = review.storedVerdict(text);
  if (v === null) return text === null || text.trim() === "" ? "" : ` Reviewer: ${cap(text)}`;
  const parts = [
    ...v.criteria
      .filter((x) => x.outcome === "not_met")
      .map((x) => `${x.id}: ${x.reason ?? "not met"}`),
    ...v.findings.map((f) => `${f.path}:${f.line} ${f.text}`),
  ];
  return parts.length === 0 ? "" : ` Reviewer: ${cap(parts.join("; "))}`;
}

const cap = (s: string) => {
  const chars = [...s.replaceAll("\n", " ").trim()];
  return chars.length <= 1500 ? chars.join("") : `${chars.slice(0, 1499).join("")}…`;
};

/** The note of an already-done claim a review did not confirm: it goes back to a plain build. */
export const notConfirmed = (verdict: string | null) =>
  `The review did not confirm that this is already done. Ready for a build.${reviewerNote(verdict)}`;
