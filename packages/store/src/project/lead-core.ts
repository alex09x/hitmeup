/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Lead Runs (no Rust counterpart): when reviews cannot settle a Ticket, it
// waits for the lead (`waits='lead'`) and a lead Run is opened for it; one
// Run is one lead round. This file holds the Run as stored, the rounds a
// Ticket used and their history, the opening of a round, and the hand-over
// to a person when `lead_rounds_max` rounds are used. The claim, renewal and
// expiry are in lead-runs.ts, the end and its decision in lead-decide.ts,
// the person's answer in lead-answer.ts. lead-route.ts routes Tickets here.

import type { Database } from "bun:sqlite";
import { ulid } from "@hitmeup/proto";
import { effectiveTx } from "./settings.ts";
import { type By, changedTx, logTx, type Ticket, ticketTx } from "./work.ts";

/** Why a Ticket came to the lead. */
export type LeadCause =
  | "stronger_failed"
  | "no_stronger"
  | "cannot_check"
  | "failed_builds"
  | "review_cap";

/** A lead Run (one lead round of a Ticket). */
export interface LeadRun {
  id: string;
  ticket_id: string;
  /** The Ticket's revision when the round was opened. */
  ticket_rev: number;
  /** The round's number among the Ticket's lead rounds: 1 for the first. */
  round: number;
  cause: LeadCause;
  /** open, claimed, done, expired, failed or retired. */
  state: string;
  agent_id: string | null;
  device_id: string | null;
  lease_until: number | null;
  /** The Ticket's revision the Run was claimed at (0 before the claim). */
  fence: number;
  /** The Ticket's candidate at the claim: the lead's `accept` must name it. */
  candidate_id: string | null;
  /** The decision, as JSON. */
  decision: string | null;
  /** Why it failed or expired. */
  why: string | null;
  /** A person's answer to an `ask` decision, as JSON (`option`, `text`). */
  answer: string | null;
  answered_by: string | null;
  answered_at: number | null;
  created_at: number;
  claimed_at: number | null;
  ended_at: number | null;
}

/** One ended lead round, as the next lead and a person read it. */
export interface LeadRound {
  round: number;
  /** The decision's kind; `failed` for a Run that failed or expired. */
  kind: string;
  reason: string;
  question: string | null;
  options: string[];
  recommended: number | null;
  answer: { option: number; text: string | null } | null;
  at: number;
}

const COLUMNS = `id,ticket_id,ticket_rev,round,CASE review_cap WHEN 1 THEN 'review_cap' ELSE cause END AS cause,
  state,agent_id,device_id,lease_until,fence,
  candidate_id,decision,why,answer,answered_by,answered_at,created_at,claimed_at,ended_at`;

/** Why an expired Run ended: its reason in the rounds and the summary. */
export const EXPIRED_REASON = "The lead Run expired: its lease ended before a decision.";

/** The longest reason of one round in the summary note, in characters. */
const SUMMARY_REASON_MAX = 300;

export function findLead(c: Database, id: string): LeadRun | null {
  return c.query<LeadRun, [string]>(`SELECT ${COLUMNS} FROM work_lead_runs WHERE id=?1`).get(id);
}

/** The open or claimed lead Run of Ticket `ticket`, if one. */
export function liveLeadOf(c: Database, ticket: string): LeadRun | null {
  return c
    .query<LeadRun, [string]>(
      `SELECT ${COLUMNS} FROM work_lead_runs WHERE ticket_id=?1 AND state IN ('open','claimed')`,
    )
    .get(ticket);
}

/** The newest lead Run in the Ticket's current cycle, if one. */
export function latestLeadOf(c: Database, ticket: string): LeadRun | null {
  return c
    .query<LeadRun, [string]>(
      `SELECT ${COLUMNS} FROM work_lead_runs WHERE ticket_id=?1
         AND ticket_rev >= COALESCE((SELECT rev FROM work_log
           WHERE item_kind='ticket' AND item_id=?1 AND from_state='done' AND to_state='ready'
           ORDER BY seq DESC LIMIT 1), 0)
         ORDER BY ticket_rev DESC, round DESC, created_at DESC LIMIT 1`,
    )
    .get(ticket);
}

/** The lead rounds Ticket `ticket` used. */
export function leadRoundsTx(c: Database, ticket: string): number {
  return (
    c
      .query<{ n: number }, [string]>("SELECT lead_rounds AS n FROM work_tickets WHERE id=?1")
      .get(ticket)?.n ?? 0
  );
}

/** The most lead rounds per Ticket in the project of `c` (`lead_rounds_max`). */
export const leadRoundsMaxTx = (c: Database): number => effectiveTx(c, "lead_rounds_max");

/** Count one more used lead round of Ticket `ticket`. */
export function countRoundTx(c: Database, ticket: string): void {
  c.query("UPDATE work_tickets SET lead_rounds=lead_rounds+1 WHERE id=?1").run(ticket);
}

const parsed = (json: string | null): Record<string, unknown> => {
  if (json === null) return {};
  try {
    const v: unknown = JSON.parse(json);
    return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** The round that lead Run `run` was, once it ended; null while it is open, claimed or retired. */
export function roundOf(run: LeadRun): LeadRound | null {
  const at = run.ended_at ?? run.created_at;
  if (run.state === "failed" || run.state === "expired") {
    const reason = run.state === "expired" ? EXPIRED_REASON : `The lead Run failed: ${run.why}`;
    const empty = { question: null, options: [], recommended: null, answer: null };
    return { round: run.round, kind: "failed", reason, ...empty, at };
  }
  if (run.state !== "done") return null;
  const d = parsed(run.decision);
  const a = parsed(run.answer);
  const options = Array.isArray(d.options) ? d.options.filter((o) => typeof o === "string") : [];
  return {
    round: run.round,
    kind: str(d.kind) ?? "unknown",
    reason: str(d.reason) ?? "",
    question: str(d.question),
    options,
    recommended: typeof d.recommended === "number" ? d.recommended : null,
    answer:
      run.answer === null
        ? null
        : { option: typeof a.option === "number" ? a.option : 0, text: str(a.text) },
    at,
  };
}

/** The ended lead rounds of Ticket `ticket`, oldest first. */
export function roundsTx(c: Database, ticket: string): LeadRound[] {
  return c
    .query<LeadRun, [string]>(
      `SELECT ${COLUMNS} FROM work_lead_runs WHERE ticket_id=?1
         AND state IN ('done','failed','expired') ORDER BY round, created_at`,
    )
    .all(ticket)
    .flatMap((r) => roundOf(r) ?? []);
}

const cut = (s: string, max: number): string => {
  const chars = [...s.trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
};

/** The note of a Ticket whose lead rounds are used: the rounds, each with its decision and reason. */
export function summaryNote(rounds: readonly LeadRound[], used: number, max: number): string {
  const lines = rounds.map(
    (r) => `Round ${r.round}: ${r.kind}: ${cut(r.reason, SUMMARY_REASON_MAX)}`,
  );
  const head = `The lead used ${used} of ${max} rounds; a person decides.`;
  return lines.length === 0 ? head : `${head} ${lines.join(" ")}`;
}

/** Why a Ticket came to the lead, in words. */
export const causeText: Record<LeadCause, string> = {
  stronger_failed: "the ticket reached its review return limit",
  no_stronger: "no stronger agent is available",
  cannot_check: "a review could not check the criteria",
  failed_builds: "its builds ended with no green result several times in a row",
  review_cap: "a critical finding remains at the cumulative review limit",
};

/** The Ticket's intent to be handed out ends: no Runner takes it while the lead or a person decides. */
function retireIntent(c: Database, ticket: string, now: number): void {
  c.query(
    "UPDATE work_dispatch SET state='retired', ended_at=?2 WHERE ticket_id=?1 AND state IN ('open','claimed')",
  ).run(ticket, now);
}

/**
 * The lead rounds of Ticket `t` are used: it waits for a person with a
 * summary note of the rounds, and the journal says so (`lead_limit`).
 */
export function handOverTx(
  c: Database,
  t: Ticket,
  by: By,
  bumped = false,
  detail: string | null = null,
): Ticket {
  const used = leadRoundsTx(c, t.id);
  const note = detail ?? summaryNote(roundsTx(c, t.id), used, leadRoundsMaxTx(c));
  retireIntent(c, t.id, by.now);
  c.query(
    "UPDATE work_tickets SET waits='person', holder=NULL, note=?2, rev=rev+?4, updated_at=?3 WHERE id=?1",
  ).run(t.id, note, by.now, bumped ? 0 : 1);
  logTx(
    c,
    "ticket",
    t.id,
    t.rev + 1,
    "lead_limit",
    by.actor,
    [t.state, t.state],
    note,
    null,
    by.now,
  );
  if (!bumped) changedTx(c, "ticket", t.id, t.chat_id, t.state, t.rev + 1, by.now);
  return ticketTx(c, t.id) ?? t;
}

/**
 * Open the next lead round of Ticket `t` (for `cause`): the Ticket waits for
 * the lead and an open lead Run waits for a claim, with a journal entry
 * (`lead_round`). When the Ticket's rounds are used it waits for a person
 * instead (handOverTx), and the result is null. `bumped`: the caller already
 * raised the Ticket's revision for this change (`t` is the Ticket before it)
 * and reports the change itself.
 */
export function openRoundTx(
  c: Database,
  t: Ticket,
  cause: LeadCause,
  by: By,
  bumped = false,
  detail: string | null = null,
): LeadRun | null {
  const used = leadRoundsTx(c, t.id);
  const max = leadRoundsMaxTx(c);
  if (used >= max && cause !== "review_cap") {
    handOverTx(c, t, by, bumped);
    return null;
  }
  c.query(
    "UPDATE work_lead_runs SET state='retired', ended_at=?2 WHERE ticket_id=?1 AND state IN ('open','claimed')",
  ).run(t.id, by.now);
  const round = used + 1;
  const prefix =
    cause === "review_cap"
      ? "Waits for one lead recommendation"
      : `Waits for the lead (round ${round} of ${max})`;
  const note = `${prefix}: ${causeText[cause]}.${detail === null ? "" : ` ${detail}`}`;
  retireIntent(c, t.id, by.now);
  c.query(
    "UPDATE work_tickets SET waits='lead', holder=NULL, note=?2, rev=rev+?4, updated_at=?3 WHERE id=?1",
  ).run(t.id, note, by.now, bumped ? 0 : 1);
  const id = ulid();
  c.query(
    `INSERT INTO work_lead_runs(id,ticket_id,ticket_rev,round,cause,state,created_at,review_cap)
       VALUES (?1,?2,?3,?4,?5,'open',?6,?7)`,
  ).run(
    id,
    t.id,
    t.rev + 1,
    round,
    cause === "review_cap" ? "stronger_failed" : cause,
    by.now,
    Number(cause === "review_cap"),
  );
  logTx(
    c,
    "ticket",
    t.id,
    t.rev + 1,
    "lead_round",
    by.actor,
    [t.state, t.state],
    note,
    null,
    by.now,
  );
  if (!bumped) changedTx(c, "ticket", t.id, t.chat_id, t.state, t.rev + 1, by.now);
  return findLead(c, id);
}

/**
 * Lead Run `run` was lost (it failed or expired) and is counted as a round:
 * the next round opens, or the Ticket waits for a person when its rounds are
 * used. A Ticket that no longer waits for the lead is left as it is.
 */
export function afterLostTx(c: Database, run: LeadRun, by: By): void {
  const t = ticketTx(c, run.ticket_id);
  if (t === null || t.waits !== "lead") return;
  if (run.cause === "review_cap") handOverTx(c, t, by);
  else openRoundTx(c, t, run.cause, by);
}
