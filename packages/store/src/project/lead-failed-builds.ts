/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead Run of a Ticket whose builds ended with no green result several
// times in a row (no Rust counterpart). settleBuild (work-review.ts) sets
// `waits='lead'` after MAX_FAILED such Runs; this opens the lead round for it
// in the same transaction, with the cause `failed_builds`. The note of the
// round names the failed builds and the last report of each, so the lead can
// rewrite the Ticket (back to Ready, the failure count restarted), return it
// with a note, supersede it, or call a person.

import type { Database } from "bun:sqlite";
import { liveLeadOf, openRoundTx } from "./lead-core.ts";
import { type Ticket, ticketTx } from "./work.ts";

/** The build Run that just ended and is not stored yet (its end is still being written). */
export interface EndingBuild {
  id: string;
  /** The state it ends in: failed, done, expired or retired. */
  state: string;
  why: string | null;
  report: string | null;
}

/** The longest report of one build in the note, in characters. */
const REPORT_MAX = 240;

const cut = (s: string, max: number): string => {
  const chars = [...s.trim().replace(/\s+/g, " ")];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
};

const line = (id: string, state: string, report: string | null, why: string | null): string => {
  const said = [why, report].filter((s): s is string => s !== null && s.trim() !== "");
  const text = said.length === 0 ? "no report" : cut(said.join("; "), REPORT_MAX);
  return `Run ${id.slice(0, 8)} (${state}): ${text}`;
};

/** The earlier builds of Ticket `ticket` that ended, newest first, at most `n`. */
function earlier(c: Database, ticket: string, skip: string, n: number) {
  return c
    .query<
      { id: string; state: string; report: string | null; why: string | null },
      [string, string, number]
    >(
      `SELECT id, state, report, why FROM work_runs
         WHERE ticket_id=?1 AND id<>?2 AND purpose<>'review' AND state<>'claimed'
         ORDER BY fence DESC LIMIT ?3`,
    )
    .all(ticket, skip, n)
    .reverse();
}

/**
 * Ticket `t` (as it was before this change) waits for the lead after its build
 * `current` ended with no green result: open the lead round, unless the Ticket
 * does not wait for the lead or a lead Run is live already. The Ticket's
 * revision was raised by the caller's change already.
 */
export function openFailedBuildsTx(
  c: Database,
  t: Ticket,
  current: EndingBuild,
  actor: string,
  now: number,
): void {
  const now_ = ticketTx(c, t.id);
  if (now_ === null || now_.waits !== "lead" || now_.state !== "ready") return;
  if (liveLeadOf(c, t.id) !== null) return;
  const before = Math.min(Math.max(now_.failed_runs - 1, 0), 4);
  const lines = [
    ...earlier(c, t.id, current.id, before).map((r) => line(r.id, r.state, r.report, r.why)),
    line(current.id, current.state, current.report, current.why),
  ];
  const detail = `${now_.note ?? ""} Failed builds, the last reports: ${lines.join(" | ")}`.trim();
  openRoundTx(c, t, "failed_builds", { actor, role: null, now }, true, detail);
}
