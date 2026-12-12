/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Runs, shared by their routes (hitmeup-server work/runs.rs): what a
// Runner's facts say, the caller as a silent Runner's agent, and the expiry
// of claims that were not renewed.

import { ApiError, delegation, type Limits, oneLine, review, work } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { returnedFromDone } from "@hitmeup/store/src/project/request-groups-fix.ts";
import type { Ticket } from "@hitmeup/store/src/project/work.ts";
import { workTicketById } from "@hitmeup/store/src/project/work.ts";
import { workPersonAccepted } from "@hitmeup/store/src/project/work-acceptance.ts";
import { workAcceptances } from "@hitmeup/store/src/project/work-acceptance-note.ts";
import { workReviewFeedback } from "@hitmeup/store/src/project/work-review.ts";
import { MAX_FAILED } from "@hitmeup/store/src/project/work-run-end.ts";
import { workExpireRun, workRunsOverdue } from "@hitmeup/store/src/project/work-run-retire.ts";
import type { Run } from "@hitmeup/store/src/project/work-runs.ts";
import type { Project } from "@hitmeup/store/src/server/projects.ts";
import { invalid } from "../errors.ts";
import { chatBy } from "../messaging/chat.ts";
import { cut, line } from "./core.ts";
import { asAgent, type Check, passed } from "./runs-view.ts";

export { asAgent, type Check, passed };

/** How long a claim holds without a renewal. */
export const LEASE_MS = 10 * 60 * 1000;

/** The ref a Run's result is pushed to: one per Run, never shared. */
export const resultRef = (t: Ticket, runId: string) =>
  `refs/heads/hmu/${t.code}-${t.n}/${runId.toLowerCase()}`;

/** The first 8 characters of an id or a commit, for a line a person reads. */
export const short = (s: string) => s.slice(0, 8);

/** A full SHA-1 or SHA-256 commit id. */
export function sha(s: string, what: string): string {
  const t = s.trim().toLowerCase();
  if (!delegation.sha(t)) throw invalid(`\`${what}\` is a full commit id.`);
  return t;
}

/** Whether `checks` are the commands of profile revision `want`, each with exit 0. */
export function green(checks: readonly Check[], want: string): boolean {
  if (checks.some((c) => c.skipped === true && c.exit !== null))
    throw invalid("A skipped check has no exit status.");
  const w = JSON.parse(want) as string[][];
  const same =
    checks.length === w.length &&
    checks.every(
      (c, i) => c.argv.length === w[i]?.length && c.argv.every((a, j) => a === w[i]?.[j]),
    );
  if (!same)
    throw invalid(
      "`checks` are not the commands of the profile this Run was handed, in its order.",
    );
  return checks.every(passed);
}

/** What a line says when a failure makes the Ticket wait for the lead. */
export const stuck = (name: string, what: string) =>
  `${name}: Running → Ready. ${what} That is ${MAX_FAILED} Runs in a row with no green result: it waits for the lead.`;

/** Retire every Run whose claim was not renewed in time: its Ticket goes back to Ready. How many expired. */
export function expireOverdue(
  project: Project,
  db: ProjectDb,
  limits: Limits,
  now: number,
): number {
  let n = 0;
  for (const r of workRunsOverdue(db, now)) {
    const t = workTicketById(db, r.ticket_id);
    if (t === null) continue;
    const name = work.ticketName(t.code, t.n);
    const what = `Run ${short(r.id)}: its Runner stopped answering.`;
    // The line is the silent Runner's agent's, when it may still post.
    let post = null;
    const agent = asAgent(project, db, r.agent_id);
    if (agent !== null) {
      try {
        const chat = chatBy(agent, "group", t.chat_id);
        const stage = r.purpose === "review" ? "Review" : "Running → Ready";
        post = line(agent, chat, t.thread_id, `${name}: ${stage}. ${what}`, limits, now);
      } catch {
        post = null;
      }
    }
    const stuckBody = cut(stuck(name, what), limits.bodyChars);
    const lines =
      post === null ? null : { post, stuck_body: stuckBody, body_chars: limits.bodyChars };
    if (workExpireRun(db, r.id, now, lines)) n += 1;
  }
  return n;
}

/** A Run that is not its Ticket's any more, as the API says it. */
export const gone = () =>
  new ApiError(
    "work.run_gone",
    "This Run is not its Ticket's any more (the Ticket was moved, the claim expired, or the device may not run).",
  ).withHint("Stop the Run. Its result is not used.");

// Conflict evidence kept in a Run's facts.

/** The conflict evidence of `run`: [] for an ordinary build, null when it is unavailable. */
export function evidence(run: Run): review.ConflictEvidence {
  if (run.facts === null) return [];
  const facts = JSON.parse(run.facts) as Record<string, unknown>;
  if (!("conflicts" in facts)) return [];
  return review.boundedEvidence(review.ConflictEvidence.parse(facts.conflicts));
}

/**
 * Whether a person accepted candidate `run` of Ticket `ticket` (read from the Ticket's journal)
 * and the agent resolved a conflict in it, whatever its evidence is now (complete evidence can
 * become unavailable when the CLI refreshes it against a moved base): the Accept of such a
 * candidate is the check of the resolution. Without a person's Accept the old recheck/Review
 * path stays, and an ordinary candidate without a conflict is not affected.
 */
export const acceptedByPerson = (db: ProjectDb, ticket: string, run: Run) =>
  conflicted(evidence(run)) && workPersonAccepted(db, ticket, run.id);

/** Whether evidence names any conflict: a diff, or unavailable evidence. */
export const conflicted = (e: review.ConflictEvidence) => e === null || e.length > 0;

/**
 * A fix carries forward unresolved evidence. A met preservation verdict settles it, as does
 * a person's acceptance of the candidate that landed and was sent back by group review.
 * Refreshing settled paths after a clean base merge can make the old diff unavailable.
 */
export function owedEvidence(db: ProjectDb, ticket: string, prev: Run): review.ConflictEvidence {
  const e = evidence(prev);
  if (!conflicted(e)) return e;
  if (
    returnedFromDone(db, ticket, prev.id) &&
    workAcceptances(db, ticket).person?.candidate === prev.id
  )
    return [];
  const v = review.storedVerdict(workReviewFeedback(db, ticket, prev.id));
  const met = v?.criteria.some((c) => c.id === review.PRESERVE_BASE_ID && c.outcome === "met");
  return met === true ? [] : e;
}

/** The facts kept with a result: its checks and the conflict evidence. */
export function facts(
  checks: readonly Check[],
  given: review.ConflictEvidence,
  previous: Run | null,
  testScope?: "affected" | "full",
  formatFix?: { argv: string[]; from_head: string; head: string; entry: number; first: Check[] },
): string {
  const conflicts = review.boundedEvidence(given);
  if (previous !== null && !review.evidenceCovers(conflicts, evidence(previous))) {
    throw invalid("The result needs a fresh diff for the earlier conflict.");
  }
  const out: Record<string, unknown> = { checks: checks.map(wireCheck) };
  if (testScope !== undefined) out.test_scope = testScope;
  if (formatFix !== undefined)
    out.format_fix = { ...formatFix, first: formatFix.first.map(wireCheck) };
  if (conflicted(conflicts)) out.conflicts = conflicts;
  return JSON.stringify(out);
}

/** A check as Rust writes it: `skipped` only when true. */
export function wireCheck(c: Check): Record<string, unknown> {
  const w: Record<string, unknown> = {
    argv: c.argv,
    exit: c.exit,
    secs: c.secs,
    tail: c.tail ?? "",
  };
  if (c.skipped === true) w.skipped = true;
  if (c.left === true) w.left = true;
  if (c.tail_cut === true) w.tail_cut = true;
  return withShown(w, c);
}

/** `w` with the check's entry number and display line, when it has them (Runners before them do not). */
export function withShown(
  w: Record<string, unknown>,
  c: { entry?: number | undefined; shown?: string | undefined },
): Record<string, unknown> {
  if (c.entry !== undefined) w.entry = c.entry;
  if (c.shown !== undefined) w.shown = c.shown;
  return w;
}

/** The summary line of a review verdict on `t`'s candidate `build`, and its outcome. */
export function reviewSummary(t: Ticket, build: Run, v: review.Verdict): [string, review.Outcome] {
  const criteria = JSON.parse(t.criteria) as { id: string }[];
  const diffs = evidence(build);
  const ids = criteria.map((c) => c.id);
  if (conflicted(diffs)) ids.push(review.PRESERVE_BASE_ID);
  const bad = review.verdictError(v, ids) ?? review.conflictVerdictError(v, diffs);
  if (bad !== undefined) throw invalid(bad);
  const unmet = v.criteria.filter((c) => c.outcome === "not_met").map((c) => c.id);
  const unknown = v.criteria.filter((c) => c.outcome === "cannot_check").length;
  const met = v.criteria.length - unmet.length - unknown;
  const which = unmet.length === 0 ? "" : ` (${unmet.join(", ")} not met)`;
  let text = `Review verdict. ${met} met, ${unmet.length} not met, ${unknown} cannot check${which}.`;
  for (const f of v.findings.slice(0, 2)) {
    text += ` ${cut(oneLine(f.path), 55)}:${f.line} ${cut(oneLine(f.text), 55)}`;
  }
  if (v.findings.length > 2) text += " More findings in the Run.";
  // A criterion that is not met decides: the fix can go on without a person.
  let outcome: review.Outcome = "met";
  // A blocking finding returns the Ticket; a nonblocking one becomes follow-up work.
  if (unmet.length > 0 || v.findings.some(review.findingBlocks)) outcome = "not_met";
  else if (unknown !== 0) outcome = "cannot_check";
  return [text, outcome];
}
