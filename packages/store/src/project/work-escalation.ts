/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Escalation after repeated failed reviews (no Rust counterpart). A Ticket
// whose reviews failed the configured number of times in a row is not dropped:
// its next build is a fix by a stronger agent, which gets every earlier review
// comment. If that build fails review too, the lead decides (a person, when no
// agent can take the coordinator role or the lead rounds are used), with the
// reason and the criteria still open. When the machine has no stronger agent,
// the escalated build ends at once with that reason and the Ticket goes
// straight to the lead. A review that cannot check the criteria goes there
// too (lead-route.ts). A review that passes resets the count (work-review.ts).

import type { Database } from "bun:sqlite";
import { strongerLack } from "@hitmeup/proto";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";
import { routeToLeadTx } from "./lead-route.ts";
import { type Ticket, ticketTx } from "./work.ts";
import type { End } from "./work-run-route.ts";
import type { Run } from "./work-runs.ts";

/** The note of a Ticket that goes back to be built by a stronger agent. */
export const escalationNote = (failed: number): string =>
  `Ready for a fix by a stronger agent: ${failed} reviews in a row found criteria not met.`;

/**
 * The criteria a review could not check (id and reason), as text for the note
 * of the fix: "" when the verdict is not JSON or has none.
 */
export function cannotCheckNote(verdict: string | null): string {
  if (verdict === null) return "";
  let list: unknown;
  try {
    list = (JSON.parse(verdict) as { criteria?: unknown }).criteria;
  } catch {
    return "";
  }
  if (!Array.isArray(list)) return "";
  const lines = (list as { id?: unknown; outcome?: unknown; reason?: unknown }[])
    .filter((c) => c !== null && typeof c === "object" && c.outcome === "cannot_check")
    .map((c) => `${String(c.id)}: ${typeof c.reason === "string" ? c.reason : "no reason given"}`);
  return lines.length === 0 ? "" : ` Could not be checked: ${lines.join("; ")}.`;
}

/** The note of a Ticket whose stronger build also failed review. */
export const STRONGER_FAILED =
  "The stronger agent's build also failed review and criteria are not met. A person accepts it, returns it once more, or cancels it.";

/** The note of a Ticket that cannot be escalated: why, in words. */
export const noStrongerNote = (why: string): string =>
  `No stronger agent is available (${why}) and criteria are not met. A person accepts it, returns it once more, or cancels it.`;

/** Why a build ended for want of a stronger agent; undefined when it did not. */
export function lackOf(t: Ticket, run: Run, end: End): string | undefined {
  if (!t.escalated || run.purpose !== "fix" || end.kind !== "failed") return undefined;
  return strongerLack(end.why);
}

/**
 * An escalated build found no stronger agent: the Ticket goes back to Review
 * with the candidate it was built from (so the open criteria stay readable)
 * and `why` in its note. It waits for the lead when lead rounds remain and an
 * agent can take the coordinator role (a lead Run is opened); otherwise for a
 * person. Returns what a Run's end gives.
 */
export function toPersonTx(
  c: Database,
  project: string,
  t: Ticket,
  actor: string,
  why: string,
  now: number,
): [state: string, waits: boolean, note: string, verdict: null] {
  let note = noStrongerNote(why);
  c.query(
    "UPDATE work_dispatch SET state='retired', ended_at=?2 WHERE ticket_id=?1 AND state IN ('open','claimed')",
  ).run(t.id, now);
  c.query(
    `UPDATE work_tickets SET state='review', waits='person', holder=NULL, candidate_id=fix_source_id,
            fix_source_id=NULL, failed_runs=0, rev=rev+1, updated_at=?2, note=?3 WHERE id=?1`,
  ).run(t.id, now, note);
  if (routeToLeadTx(c, project, { ...t, state: "review" }, "no_stronger", actor, now)) {
    // The lead's round note (or the summary at the limit) replaces the person's.
    note = ticketTx(c, t.id)?.note ?? note;
  }
  return ["review", true, note, null];
}

/** The returns of Ticket `ticket` by a person from Review to Ready, oldest first, with their notes: what an escalated build reads next to the review verdicts. */
export function workPersonReturns(
  db: ProjectDb,
  ticket: string,
): { at: number; by: string; note: string | null }[] {
  return read(db, (c) =>
    c
      .query<{ at: number; by: string; note: string | null }, [string]>(
        `SELECT l.created_at AS at, l.actor_id AS by, l.note AS note FROM work_log l
           JOIN principals p ON p.id=l.actor_id AND p.kind='human'
          WHERE l.item_kind='ticket' AND l.item_id=?1 AND l.op='moved'
            AND l.from_state='review' AND l.to_state='ready' ORDER BY l.rowid`,
      )
      .all(ticket),
  );
}

/** Every review verdict of Ticket `ticket` (oldest first; all of them unless `limit` caps it to the newest): what an escalated build reads. */
export function workReviewVerdicts(
  db: ProjectDb,
  ticket: string,
  limit = -1,
): { run: string; candidate: string | null; verdict: unknown }[] {
  const rows = read(db, (c) =>
    c
      .query<{ id: string; candidate_id: string | null; v: string }, [string, number]>(
        `SELECT id, candidate_id, verdict AS v FROM work_runs
          WHERE ticket_id=?1 AND purpose='review' AND state='done' AND verdict IS NOT NULL
          ORDER BY fence DESC LIMIT ?2`,
      )
      .all(ticket, limit),
  );
  return rows.reverse().map((r) => {
    let verdict: unknown = r.v;
    try {
      verdict = JSON.parse(r.v);
    } catch {
      // A verdict that is plain text stays text.
    }
    return { run: r.id, candidate: r.candidate_id, verdict };
  });
}
