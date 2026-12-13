/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end of a lead Run: one decision, applied in the same transaction, or a
// failure. Every end is a lead round, written to the Ticket's journal with
// its kind (`lead_<kind>`) and reason. The decisions:
// - rewrite: new title, text, criteria and profile; the Ticket starts again
//   from scratch (Ready, a build, no fix source, counts reset);
// - split and replan: lead-plan.ts;
// - close: cancelled (not needed) or superseded by the Ticket it names (the
//   Tickets that waited for it wait for that one);
// - accept: the candidate in Review is accepted, refused as gone when the
//   Ticket's revision or candidate changed since the claim;
// - ask: the Ticket waits for a person with one question (lead-answer.ts).
// A failure counts as a round too: the next round opens, or a person takes
// the Ticket when its rounds are used.

import type { Database } from "bun:sqlite";
import { type lead, work as proto } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { sameBytes } from "../ops.ts";
import { immediate } from "../tx.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { afterLostTx, countRoundTx, findLead, handOverTx, type LeadRun } from "./lead-core.ts";
import {
  buildingOf,
  criteriaJson,
  endTicketTx,
  handOffTx,
  type LeadLines,
  replanTx,
  repointTx,
  splitTx,
} from "./lead-plan.ts";
import { heldLeadTx, liveLeadTx } from "./lead-runs.ts";
import { supersededLine } from "./queue-request-line.ts";
import { type By, changedTx, logTx, requestTx, type Ticket, ticketTx } from "./work.ts";
import { blocked, pending } from "./work-comments.ts";
import { openTx, retireTx } from "./work-dispatch.ts";
import { candidateTx } from "./work-review.ts";
import { lineTx } from "./work-run-end.ts";
import { rule } from "./work-sender.ts";
import { lineOf, releaseDependents } from "./work-shape.ts";

export type { LeadLines } from "./lead-plan.ts";

/** What the lead's end says: one decision, or a failure (exactly one of them). */
export interface LeadEnd {
  fence: number;
  key: string;
  digest: Uint8Array;
  session: string;
  decision: lead.Decision | null;
  failed: string | null;
}

/** What an end did: the Run, its Ticket now, and the Tickets a split made. */
export interface LeadEnded {
  run: LeadRun;
  ticket: Ticket;
  created: Ticket[];
}

const gone = () => new StoreError({ kind: "run_gone" });

type Of<K extends lead.DecisionKind> = Extract<lead.Decision, { kind: K }>;

/** The journal entry and the event of a change of Ticket `t` (one revision on) to `to`. */
function changeTx(
  c: Database,
  t: Ticket,
  to: string,
  op: string,
  reason: string,
  by: By,
  line: string | null,
): void {
  logTx(c, "ticket", t.id, t.rev + 1, op, by.actor, [t.state, to], reason, line, by.now);
  changedTx(c, "ticket", t.id, t.chat_id, to, t.rev + 1, by.now);
}

function rewriteTx(c: Database, t: Ticket, d: Of<"rewrite">, by: By, line: string | null): void {
  buildingOf(c, t);
  retireTx(c, t.id, by.now);
  c.query(
    `UPDATE work_tickets SET title=?2, text=?3, criteria=?4, criteria_rev=criteria_rev+1, profile=?5,
            state='ready', purpose='build', waits=NULL, holder=NULL, note=?6,
            fix_source_id=NULL, candidate_id=NULL, accepted_candidate_id=NULL, fix_round=0, review_cap_fix=0,
            review_returns=0, failed_reviews=0, escalated=0, failed_runs=0, rev=rev+1, updated_at=?7 WHERE id=?1`,
  ).run(t.id, d.title, d.text, criteriaJson(d.criteria), d.profile, d.reason, by.now);
  openTx(c, t.id, t.rev + 1, "build", by.now);
  changeTx(c, t, "ready", "lead_rewrite", d.reason, by, line);
}

/** The Ticket `name` (`site#3`) names in this project. */
function named(c: Database, name: string): Ticket {
  // `code#n` as the board writes it; a code of an older project may not fit
  // the code rule, so the cut at the last `#` is tried as well.
  const cut = name.lastIndexOf("#");
  const n = Number(name.slice(cut + 1));
  const p =
    proto.parseTicketName(name) ??
    (cut > 0 && Number.isSafeInteger(n) && n >= 1 ? { code: name.slice(0, cut), n } : undefined);
  const r = p === undefined ? null : requestTx(c, p.code);
  const id =
    p === undefined || r === null
      ? undefined
      : c
          .query<{ id: string }, [string, number]>(
            "SELECT id FROM work_tickets WHERE request_id=?1 AND n=?2",
          )
          .get(r.id, p.n)?.id;
  const t = id === undefined ? null : ticketTx(c, id);
  if (t === null) throw rule(`There is no Ticket ${name}.`);
  return t;
}

function closeTx(
  db: ProjectDb,
  c: Database,
  t: Ticket,
  d: Of<"close">,
  by: By,
  lines: LeadLines,
  line: string | null,
): void {
  if (d.outcome === "cancelled") {
    const note = `Cancelled by the lead: ${d.reason}`;
    endTicketTx(db, c, t, "cancelled", note, "lead_close", d.reason, by, line);
    const ended = ticketTx(c, t.id) ?? t;
    releaseDependents(db, c, ended, by, lines.post, lines.body_chars, "cancelled", null);
    return;
  }
  const by_ = named(c, d.replaced_by ?? "");
  if (by_.id === t.id) throw rule("A Ticket is not replaced by itself.");
  const name = `${by_.code}#${by_.n}`;
  // Who reads this Ticket reads its replacement: of the same group only.
  if (by_.chat_id !== t.chat_id) throw rule(`${name} is not of this Ticket's group.`);
  const note = `Superseded by ${name} (the lead): ${d.reason}`;
  endTicketTx(db, c, t, "superseded", note, "lead_close", d.reason, by, line);
  repointTx(c, t.id, t.chat_id, [by_.id]);
  // The Tickets of other Requests kept the block: they wait for a person.
  handOffTx(db, c, t, by, lines, null);
  // A replacement already in the base branch releases what waited.
  if (by_.state === "done") {
    releaseDependents(db, c, by_, by, lines.post, lines.body_chars, "done", null);
  }
  const ended = ticketTx(c, t.id) ?? t;
  supersededLine(db, c, ended, by, lines.post, lines.body_chars);
}

function acceptTx(
  c: Database,
  run: LeadRun,
  t: Ticket,
  d: Of<"accept">,
  by: By,
  line: string | null,
): void {
  if (t.state !== "review" || t.candidate_id === null) {
    throw rule("There is no candidate in Review to accept.");
  }
  // The candidate the lead saw at the claim, on the Ticket as it was then.
  if (t.rev !== run.fence || t.candidate_id !== run.candidate_id) throw gone();
  const candidate = candidateTx(c, t);
  if (candidate === null) throw gone();
  if (d.candidate !== candidate.id && d.candidate !== candidate.head_sha) throw gone();
  if (blocked(c, t.id) || pending(c, t.id)) {
    throw rule("An open comment needs an answer or a person's decision before acceptance.");
  }
  retireTx(c, t.id, by.now);
  c.query(
    `UPDATE work_tickets SET state='accepted', accepted_candidate_id=?2, waits=NULL, holder=NULL,
            note=?3, queue_hold=0, review_returns=0, rev=rev+1, updated_at=?4 WHERE id=?1`,
  ).run(t.id, candidate.id, d.reason, by.now);
  c.query("DELETE FROM work_ticket_landing WHERE ticket_id=?1").run(t.id);
  changeTx(c, t, "accepted", "lead_accept", d.reason, by, line);
}

function askTx(c: Database, t: Ticket, d: Of<"ask">, by: By, line: string | null): void {
  c.query(
    "UPDATE work_tickets SET waits='person', holder=NULL, note=?2, rev=rev+1, updated_at=?3 WHERE id=?1",
  ).run(t.id, `The lead asks: ${d.question}`, by.now);
  changeTx(c, t, t.state, "lead_ask", d.reason, by, line);
}

/** The line of the decision in the Ticket's thread. */
function said(t: Ticket, d: lead.Decision): string {
  const name = `${t.code}#${t.n}`;
  switch (d.kind) {
    case "ask":
      return `${name}: the lead asks a person: ${d.question}`;
    case "close":
      return `${name}: ${d.outcome} by the lead: ${d.reason}`;
    default:
      return `${name}: the lead decided ${d.kind}: ${d.reason}`;
  }
}

/** Apply decision `d` of lead Run `run` on Ticket `t`; the Tickets a split made. */
function applyTx(
  db: ProjectDb,
  c: Database,
  run: LeadRun,
  t: Ticket,
  d: lead.Decision,
  by: By,
  lines: LeadLines,
): Ticket[] {
  const line = lineTx(db, c, lineOf(lines.post, t.thread_id), said(t, d), lines.body_chars);
  switch (d.kind) {
    case "rewrite":
      rewriteTx(c, t, d, by, line);
      return [];
    case "split":
      return splitTx(db, c, t, d, by, lines, line);
    case "replan":
      replanTx(db, c, t, d, by, lines, line);
      return [];
    case "close":
      closeTx(db, c, t, d, by, lines, line);
      return [];
    case "accept":
      acceptTx(c, run, t, d, by, line);
      return [];
    case "ask":
      askTx(c, t, d, by, line);
      return [];
  }
}

/** The kept end of Run `id`: its key and digest, and the Tickets a split made. */
function endOf(c: Database, id: string) {
  return c
    .query<
      { end_key: string | null; end_digest: Uint8Array | null; created: string | null },
      [string]
    >("SELECT end_key, end_digest, created FROM work_lead_runs WHERE id=?1")
    .get(id);
}

/** The Tickets of the ids `created` keeps (JSON), in order. */
function createdOf(c: Database, created: string | null): Ticket[] {
  const ids: unknown = created === null ? [] : JSON.parse(created);
  return Array.isArray(ids)
    ? ids.flatMap((id) => (typeof id === "string" ? (ticketTx(c, id) ?? []) : []))
    : [];
}

function ended(c: Database, run: LeadRun, created: Ticket[]): LeadEnded {
  const ticket = ticketTx(c, run.ticket_id);
  if (ticket === null) throw gone();
  return { run, ticket, created };
}

/**
 * End lead Run `id` as `end` says, by its holder `asked`: the decision is
 * applied, or the failure written, in one transaction, and the round is
 * counted. The same end again (key and digest) is a replay; another end of
 * an ended Run, or of one no longer live, is refused as gone.
 */
export function workLeadEnd(
  db: ProjectDb,
  id: string,
  end: LeadEnd,
  asked: By,
  lines: LeadLines,
): LeadEnded {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const by: By = { ...asked, now: clock(db) };
      const run = findLead(tx, id);
      if (run === null) throw gone();
      const kept = endOf(tx, id);
      if (kept?.end_key != null) {
        // A replay is the holder's own: its agent, device session and fence.
        heldLeadTx(tx, run, end.fence, by, end.session);
        if (kept.end_key !== end.key || kept.end_digest === null) throw gone();
        if (!sameBytes(kept.end_digest, end.digest)) {
          throw new StoreError({ kind: "idempotency_key_reused" });
        }
        return ended(tx, run, createdOf(tx, kept.created));
      }
      const t = liveLeadTx(tx, db, run, end.fence, by, end.session);
      if ((end.decision === null) === (end.failed === null)) {
        throw new StoreError({ kind: "invalid", message: "Give one decision or a failure." });
      }
      const state = end.failed === null ? "done" : "failed";
      const decision = end.decision === null ? null : JSON.stringify(end.decision);
      tx.query(
        `UPDATE work_lead_runs SET state=?2, decision=?3, why=?4, end_key=?5, end_digest=?6,
                ended_at=?7 WHERE id=?1`,
      ).run(id, state, decision, end.failed, end.key, end.digest, by.now);
      countRoundTx(tx, t.id);
      const now = findLead(tx, id) ?? run;
      if (end.decision === null) {
        const why = end.failed ?? "";
        logTx(
          tx,
          "ticket",
          t.id,
          t.rev,
          "lead_failed",
          by.actor,
          [t.state, t.state],
          why,
          null,
          by.now,
        );
        afterLostTx(tx, now, by);
        return ended(tx, now, []);
      }
      if (run.cause === "review_cap" && end.decision.kind !== "ask") {
        handOverTx(tx, t, by);
        return ended(tx, now, []);
      }
      const created = applyTx(db, tx, run, t, end.decision, by, lines);
      if (created.length > 0) {
        const ids = JSON.stringify(created.map((x) => x.id));
        tx.query("UPDATE work_lead_runs SET created=?2 WHERE id=?1").run(id, ids);
      }
      return ended(tx, now, created);
    }),
  );
}
