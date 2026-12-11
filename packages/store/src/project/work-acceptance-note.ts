/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The earlier acceptance of a Ticket, read from its journal and its Runs: who
// accepted (a person or the lead), the note, the head of the candidate that
// was accepted and the review verdict that candidate had.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";

/** One acceptance of a Ticket. */
export interface Acceptance {
  /** When it was made (ms). */
  at: number;
  /** The principal that made it. */
  by: string;
  /** The note the accepter gave; null when none. */
  note: string | null;
  /** The head of the candidate that was accepted; null when the Ticket had no candidate Run then. */
  head_sha: string | null;
  /** The id of that candidate's Run. */
  candidate: string | null;
  /** The newest review verdict of that candidate (parsed when it is JSON); null when it had none. */
  verdict: unknown;
}

/** The latest acceptance of a Ticket by a person and by the lead; each null when there is none. */
export interface Acceptances {
  person: (Acceptance & { seq: number }) | null;
  lead: (Acceptance & { seq: number }) | null;
}

interface Row {
  seq: number;
  actor_id: string;
  created_at: number;
  note: string | null;
}

/** The newest candidate Run of the Ticket that existed at `at`, other than `skip`. */
function candidateAt(c: Database, ticket: string, at: number, skip: string | null) {
  return c
    .query<{ id: string; head_sha: string }, [string, number, string | null]>(
      `SELECT id, head_sha FROM work_runs
        WHERE ticket_id=?1 AND purpose IN ('build','fix','queue') AND head_sha IS NOT NULL
          AND state='done' AND created_at<=?2 AND (?3 IS NULL OR id<>?3)
        ORDER BY created_at DESC, fence DESC LIMIT 1`,
    )
    .get(ticket, at, skip);
}

/** The newest verdict that review Runs of candidate Run `cand` had finished by `at`. */
function verdictOf(c: Database, ticket: string, cand: string, at: number): unknown {
  const row = c
    .query<{ v: string }, [string, string, number]>(
      `SELECT r.verdict AS v FROM work_runs r
        WHERE r.ticket_id=?1 AND r.purpose='review' AND r.state='done' AND r.verdict IS NOT NULL
          AND r.candidate_id=?2 AND COALESCE(r.ended_at, r.created_at)<=?3
        ORDER BY r.fence DESC LIMIT 1`,
    )
    .get(ticket, cand, at);
  if (row === null) return null;
  try {
    return JSON.parse(row.v);
  } catch {
    return row.v;
  }
}

/**
 * The latest acceptance of Ticket `ticket` by a human and by the lead, with their notes. An
 * acceptance that a later return to Ready or a later lead rewrite undid does not count. `skip`
 * is a Run that is not the accepted candidate (the one being reviewed now).
 */
export function workAcceptances(
  db: ProjectDb,
  ticket: string,
  skip: string | null = null,
): Acceptances {
  return read(db, (c) => {
    const last = (sql: string): Row | null =>
      c.query<Row, [string]>(`${sql} ORDER BY l.seq DESC LIMIT 1`).get(ticket);
    const person = last(
      `SELECT l.seq, l.actor_id, l.created_at, l.note FROM work_log l
         JOIN principals p ON p.id=l.actor_id AND p.kind='human'
        WHERE l.item_kind='ticket' AND l.item_id=?1 AND l.op='moved' AND l.to_state='accepted'`,
    );
    const lead = last(
      `SELECT l.seq, l.actor_id, l.created_at, l.note FROM work_log l
        WHERE l.item_kind='ticket' AND l.item_id=?1 AND l.op='lead_accept'`,
    );
    const undone = (seq: number): boolean =>
      (c
        .query<{ n: number }, [string, number]>(
          `SELECT COUNT(*) AS n FROM work_log l
            WHERE l.item_kind='ticket' AND l.item_id=?1 AND l.seq>?2
              AND ((l.op='moved' AND l.from_state='review' AND l.to_state='ready')
                OR l.op IN ('lead_rewrite','lead_close'))`,
        )
        .get(ticket, seq)?.n ?? 0) > 0;
    const one = (r: Row | null): (Acceptance & { seq: number }) | null => {
      if (r === null || undone(r.seq)) return null;
      const cand = candidateAt(c, ticket, r.created_at, skip);
      return {
        seq: r.seq,
        at: r.created_at,
        by: r.actor_id,
        note: r.note,
        head_sha: cand?.head_sha ?? null,
        candidate: cand?.id ?? null,
        verdict: cand === null ? null : verdictOf(c, ticket, cand.id, r.created_at),
      };
    };
    return { person: one(person), lead: one(lead) };
  });
}
