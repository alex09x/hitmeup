/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A person's answer to the lead's question (an `ask` decision): the chosen
// option and optional words are kept with the lead Run and written to the
// Ticket's journal (`lead_answer`), and the next lead round opens, which
// reads them. When the Ticket's lead rounds are used, the answer is kept and
// the Ticket waits for the person with the summary of the rounds. Also the
// rounds of a Ticket and its open question, as the hand-off and the view
// read them.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import {
  handOverTx,
  type LeadRound,
  type LeadRun,
  latestLeadOf,
  leadRoundsMaxTx,
  leadRoundsTx,
  openRoundTx,
  roundOf,
  roundsTx,
} from "./lead-core.ts";
import type { LeadLines } from "./lead-plan.ts";
import { atRev, type By, logTx, type Ticket, ticketTx } from "./work.ts";
import { lineTx } from "./work-run-end.ts";
import { rule, senderTx } from "./work-sender.ts";
import { lineOf } from "./work-shape.ts";

/** The person's answer: the chosen option (from 1) and optional words. */
export interface LeadAnswer {
  option: number;
  text: string | null;
}

/** The lead's question a person has not answered yet. */
export interface LeadQuestion {
  run_id: string;
  round: number;
  question: string;
  options: string[];
  recommended: number;
  asked_at: number;
}

/** The question of lead Run `run`, while it waits for a person's answer on Ticket `t`. */
function questionOf(t: Ticket, run: LeadRun | null): LeadQuestion | null {
  if (run === null || t.waits !== "person" || run.answer !== null) return null;
  const r = roundOf(run);
  if (r === null || r.kind !== "ask" || r.question === null) return null;
  return {
    run_id: run.id,
    round: r.round,
    question: r.question,
    options: r.options,
    recommended: r.recommended ?? 1,
    asked_at: r.at,
  };
}

/** The open question of Ticket `t`, if the lead asked one that waits for an answer. */
export function openQuestionTx(c: Database, t: Ticket): LeadQuestion | null {
  return questionOf(t, latestLeadOf(c, t.id));
}

/** The lead part of Ticket `id`: rounds used and the most, its ended rounds, and an open question. */
export function workLeadOf(
  db: ProjectDb,
  id: string,
): { used: number; max: number; rounds: LeadRound[]; question: LeadQuestion | null } | null {
  return read(db, (c) => {
    const t = ticketTx(c, id);
    if (t === null) return null;
    return {
      used: leadRoundsTx(c, id),
      max: leadRoundsMaxTx(c),
      rounds: roundsTx(c, id),
      question: openQuestionTx(c, t),
    };
  });
}

/** `by` is a person who may write on the board item of Ticket `t`. */
function person(c: Database, project: string, t: Ticket, by: By): void {
  const human = c
    .query<{ x: number }, [string]>(
      "SELECT EXISTS(SELECT 1 FROM principals WHERE id=?1 AND kind='human' AND removed_at IS NULL) AS x",
    )
    .get(by.actor)?.x;
  if (human !== 1) throw new StoreError({ kind: "forbidden" });
  senderTx(c, project, t.chat_id, by, t.request_seq);
}

/**
 * Answer the lead's open question on Ticket `id` (at `ifRev`) as the person
 * `asked`: the answer is kept with the lead Run and journaled, and the next
 * lead round opens (or, at the round limit, the Ticket waits for the person
 * with the summary). The Ticket as it is then.
 */
export function workLeadAnswer(
  db: ProjectDb,
  id: string,
  ifRev: number,
  answer: LeadAnswer,
  asked: By,
  lines: LeadLines,
): Ticket {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const by: By = { ...asked, now: clock(db) };
      const t = ticketTx(tx, id);
      if (t === null) throw new StoreError({ kind: "not_found" });
      atRev(t.rev, ifRev);
      person(tx, db.projectId, t, by);
      const run = latestLeadOf(tx, t.id);
      const q = questionOf(t, run);
      if (q === null || run === null) throw rule("The lead has no open question on this Ticket.");
      const option = q.options[answer.option - 1];
      if (!Number.isInteger(answer.option) || option === undefined) {
        throw rule("`option` is not one of the options.");
      }
      const text = answer.text === null || answer.text.trim() === "" ? null : answer.text;
      tx.query(
        "UPDATE work_lead_runs SET answer=?2, answered_by=?3, answered_at=?4 WHERE id=?1",
      ).run(run.id, JSON.stringify({ option: answer.option, text }), by.actor, by.now);
      const words = `Option ${answer.option}: ${option}${text === null ? "" : `. ${text}`}`;
      const body = `${t.code}#${t.n}: a person answered the lead: ${words}`;
      const line = lineTx(db, tx, lineOf(lines.post, t.thread_id), body, lines.body_chars);
      logTx(
        tx,
        "ticket",
        t.id,
        t.rev,
        "lead_answer",
        by.actor,
        [t.state, t.state],
        words,
        line,
        by.now,
      );
      if (run.cause === "review_cap") handOverTx(tx, t, by);
      else openRoundTx(tx, t, run.cause, by);
      const out = ticketTx(tx, t.id);
      if (out === null) throw new StoreError({ kind: "not_found" });
      return out;
    }),
  );
}
