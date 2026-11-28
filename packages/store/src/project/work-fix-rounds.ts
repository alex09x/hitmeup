/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How many fix rounds a Ticket gets before a person decides (hitmeup-store
// project/work_fix_rounds.rs): a project setting. A review that still finds
// criteria not met after the last round gives the Ticket to a person, with
// those criteria; the person may return it once more.

import type { Database } from "bun:sqlite";
import { review } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import type { Ticket } from "./work.ts";
import { workReviewFeedback } from "./work-review.ts";
import { rule } from "./work-sender.ts";
import { adminTx } from "./work-setup.ts";

export const DEFAULT_FIX_ROUNDS = 2;
export const MAX_FIX_ROUNDS = 5;
const KEY = "work.max_fix_rounds";

/** The project's fix round limit. */
export function limitTx(c: Database): number {
  const v = c
    .query<{ v: string }, [string]>("SELECT value AS v FROM meta WHERE key=?1")
    .get(KEY)?.v;
  // As Rust's i64 parse: digits only, with an optional sign.
  const n = v !== undefined && /^[+-]?\d+$/.test(v) ? Number(v) : Number.NaN;
  return n >= 1 && n <= MAX_FIX_ROUNDS ? n : DEFAULT_FIX_ROUNDS;
}

/** Whether `t` may go back for another fix by `actor`: under the limit, or one round more when a person says so. */
export function mayReturn(c: Database, t: Ticket, actor: string): boolean {
  const limit = limitTx(c);
  if (t.fix_round < limit) return true;
  const person =
    c
      .query("SELECT 1 FROM principals WHERE id=?1 AND kind='human' AND removed_at IS NULL")
      .get(actor) !== null;
  return person && t.fix_round === limit;
}

/** The project's fix round limit. */
export function workMaxFixRounds(db: ProjectDb): number {
  return read(db, limitTx);
}

/** Set the project's fix round limit (1 to MAX_FIX_ROUNDS); an admin only. */
export function workSetMaxFixRounds(db: ProjectDb, n: number, by: string): number {
  if (!Number.isInteger(n) || n < 1 || n > MAX_FIX_ROUNDS)
    throw rule(`Give from 1 to ${MAX_FIX_ROUNDS} fix rounds.`);
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      tx.query(
        "INSERT INTO meta(key, value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      ).run(KEY, String(n));
      return n;
    }),
  );
}

/** The criteria the last review of `t` found not met, while `t` waits for a person in Review. */
export function workOpenCriteria(db: ProjectDb, t: Ticket): review.Criterion[] {
  if (t.state !== "review" || t.waits !== "person") return [];
  const verdict = workReviewFeedback(db, t.id, t.candidate_id);
  if (verdict === null) return [];
  let v: unknown;
  try {
    v = JSON.parse(verdict);
  } catch {
    v = null;
  }
  const list = (v as { criteria?: unknown } | null)?.criteria;
  if (!Array.isArray(list)) return [];
  // Each criterion alone, so a field added later hides no other.
  return list.flatMap((c) => {
    const r = review.Criterion.safeParse(c);
    return r.success && r.data.outcome === "not_met" ? [r.data] : [];
  });
}
