/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The rounds of a chain of asks (xtalk, no Rust reference). A chain is the
// first ask and the asks that refer back to it; a round is a question of the
// asked project's planner and the asking project's answer, or an answer
// without work and a new ask on the same topic. After `ROUNDS_MAX` rounds
// with no plan and no agreement the conversation stops: no coordinator job,
// no question and no answer without work is accepted on the chain, and a
// person of the asking project decides (accept the answer, or order the
// work). Both sides count from the same events and keep the count under the
// chain's first ask, so a new ask on the same chain cannot reset it.

import type { Database } from "bun:sqlite";
import { ask as proto, TEXT_MAX } from "@hitmeup/proto";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";
import { rule } from "./work-sender.ts";

/** What a person decided at the limit. */
export type Decision = "accept" | "work";

/** The state of one chain, as one side keeps it. */
export interface Chain {
  link_id: string;
  root_ask: string;
  rounds: number;
  /** The half of a round that has happened. */
  pending: "question" | "answer" | null;
  /** The last question of the asked project's planner. */
  asked_question: string | null;
  /** The last answer without work of the asked project's planner: its position. */
  asked_answer: string | null;
  /** The last words of the asking project (its answer or its new ask). */
  asking_position: string | null;
  stopped_at: number | null;
  decision: Decision | null;
}

const COLS =
  "link_id, root_ask, rounds, pending, asked_question, asked_answer, asking_position, stopped_at, decision";

/** The words of the refusal on a chain that hit the limit. */
export const STOPPED = `This conversation reached ${proto.ROUNDS_MAX} rounds with no plan and no agreement: it is stopped, and a person decides.`;

/** The first ask of the chain ask `ask` belongs to, over `link` (any side knows its own tables). */
export function rootOf(tx: Database, link: string, ask: string): string {
  let at = ask;
  for (let i = 0; i < 1000; i++) {
    const row = tx
      .query<{ p: string | null }, [string, string]>(
        `SELECT previous_ask AS p FROM work_asks WHERE link_id=?1 AND id=?2
          UNION ALL SELECT previous_ask FROM work_ask_origins WHERE link_id=?1 AND ask_id=?2 LIMIT 1`,
      )
      .get(link, at);
    if (row === null || row.p === null) return at;
    at = row.p;
  }
  return at;
}

/** The chain ask `ask` belongs to; null while nothing was counted on it. */
export function chainOf(tx: Database, link: string, ask: string): Chain | null {
  return tx
    .query<Chain, [string, string]>(
      `SELECT ${COLS} FROM work_ask_chains WHERE link_id=?1 AND root_ask=?2`,
    )
    .get(link, rootOf(tx, link, ask));
}

function keep(tx: Database, link: string, ask: string): Chain {
  const root = rootOf(tx, link, ask);
  tx.query("INSERT OR IGNORE INTO work_ask_chains(link_id, root_ask) VALUES(?1,?2)").run(
    link,
    root,
  );
  const c = chainOf(tx, link, root);
  if (c === null) throw new Error("unreachable: the chain was just made");
  return c;
}

// The most the wire allows, so an accepted answer is whole.
const words = (text: string): string => [...text.trim()].slice(0, TEXT_MAX).join("");

/** Whether the chain of `ask` reached the limit: nothing more is asked or answered on it. */
export function reachedTx(tx: Database, link: string, ask: string): boolean {
  return (chainOf(tx, link, ask)?.rounds ?? 0) >= proto.ROUNDS_MAX;
}

/** Throws the stop as a work rule when the chain of `ask` reached the limit. */
export function refuseIfReachedTx(tx: Database, link: string, ask: string): void {
  if (reachedTx(tx, link, ask)) throw rule(STOPPED);
}

/** A question of the asked project's planner is in the thread of `ask` (it is half a round). */
export function noteQuestionTx(tx: Database, link: string, ask: string, text: string): void {
  const c = keep(tx, link, ask);
  if (c.rounds >= proto.ROUNDS_MAX) return;
  tx.query(
    "UPDATE work_ask_chains SET pending='question', asked_question=?3 WHERE link_id=?1 AND root_ask=?2",
  ).run(link, c.root_ask, words(text));
}

/** The asked project's planner answered the ask without work (half a round). */
export function noteAnswerTx(tx: Database, link: string, ask: string, text: string): void {
  const c = keep(tx, link, ask);
  if (c.rounds >= proto.ROUNDS_MAX) return;
  tx.query(
    "UPDATE work_ask_chains SET pending='answer', asked_answer=?3 WHERE link_id=?1 AND root_ask=?2",
  ).run(link, c.root_ask, words(text));
}

/** Count the round that `pending` half opened and `text` closes; stops the chain at the limit. */
function close(
  tx: Database,
  link: string,
  ask: string,
  half: "question" | "answer",
  text: string,
  now: number,
): void {
  const c = chainOf(tx, link, ask);
  if (c === null || c.pending !== half || c.rounds >= proto.ROUNDS_MAX) return;
  const rounds = c.rounds + 1;
  tx.query(
    `UPDATE work_ask_chains SET rounds=?3, pending=NULL, asking_position=?4,
            stopped_at=CASE WHEN ?3>=?5 THEN ?6 ELSE stopped_at END
      WHERE link_id=?1 AND root_ask=?2`,
  ).run(link, c.root_ask, rounds, words(text), proto.ROUNDS_MAX, now);
}

/** The asking project answered a question of the planner (a message in the thread of `ask`): a round is complete. */
export function noteReplyTx(
  tx: Database,
  link: string,
  ask: string,
  text: string,
  now: number,
): void {
  close(tx, link, ask, "question", text, now);
}

/** A new ask `ask` on the chain of `previous` came after an answer without work: a round is complete. */
export function noteObjectionTx(
  tx: Database,
  link: string,
  ask: string,
  text: string,
  now: number,
): void {
  close(tx, link, ask, "answer", text, now);
}

/** The chain ask `ask` over `link` belongs to, as this side counted it. */
export const workAskRounds = (db: ProjectDb, link: string, ask: string): Chain | null =>
  read(db, (c) => chainOf(c, link, ask));

/** The chain of `ask` stopped at the limit and nobody decided yet. */
export function undecidedTx(tx: Database, link: string, ask: string): Chain | null {
  const c = chainOf(tx, link, ask);
  return c !== null && c.rounds >= proto.ROUNDS_MAX && c.decision === null ? c : null;
}

/** The work was ordered: the planner plans, and may neither ask nor answer without work. */
export function mustPlanTx(tx: Database, link: string, ask: string): boolean {
  return chainOf(tx, link, ask)?.decision === "work";
}

/** Record `decision` on the stopped chain of `ask`; whether it was recorded (false: not stopped, or decided before). */
export function decideTx(
  tx: Database,
  link: string,
  ask: string,
  decision: Decision,
  now: number,
): boolean {
  const c = keep(tx, link, ask);
  if (c.decision !== null) return false;
  // The order may reach the asked project before its own count did: it stops there too.
  if (c.rounds < proto.ROUNDS_MAX && decision === "accept") return false;
  return (
    tx
      .query(
        `UPDATE work_ask_chains SET decision=?3, rounds=max(rounds,?4), pending=NULL,
                stopped_at=coalesce(stopped_at,?5) WHERE link_id=?1 AND root_ask=?2 AND decision IS NULL`,
      )
      .run(link, c.root_ask, decision, proto.ROUNDS_MAX, now).changes !== 0
  );
}
