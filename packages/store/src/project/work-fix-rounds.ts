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
import { review, settings } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { effectiveTx, globalsTx, setProjectSettingTx } from "./settings.ts";
import { personMayAct, type Ticket } from "./work.ts";
import { workReviewFeedback } from "./work-review.ts";
import { rule } from "./work-sender.ts";

// The limit is the work setting "failed reviews before escalation" less one
// (settings.ts): the failed review after the last fix round is the one that
// escalates. `/fix-rounds` reads the effective value and writes the
// project's override of that setting.

const KEY = "review_failures_before_escalation";
export const DEFAULT_FIX_ROUNDS = settings.defaults()[KEY] - 1;
/** The fewest and most fix rounds: the escalation setting's limits less one. */
export const MIN_FIX_ROUNDS = settings.ESCALATION_LIMITS.min - 1;
export const MAX_FIX_ROUNDS = settings.ESCALATION_LIMITS.max - 1;

/** The project's fix round limit. */
export function limitTx(c: Database): number {
  return effectiveTx(c, KEY) - 1;
}

/** The fix round limit of a project that does not override it (the global default). */
export function workDefaultFixRounds(db: ProjectDb): number {
  return read(db, (c) => globalsTx(c)[KEY] - 1);
}

/** The work log op and note that show the count of failed reviews was started again. */
export const COUNT_RESTARTED = "count_restarted";
export const COUNT_RESTARTED_NOTE = "The count of failed reviews was started again.";

/** Whether `actor` is a person (a human principal that is not removed). */
export function isPerson(c: Database, actor: string): boolean {
  return (
    c
      .query("SELECT 1 FROM principals WHERE id=?1 AND kind='human' AND removed_at IS NULL")
      .get(actor) !== null
  );
}

/** Whether `t` may go back for another fix by `actor`: under the limit, or one round more when a person says so. */
export function mayReturn(c: Database, t: Ticket, actor: string): boolean {
  const limit = limitTx(c);
  if (t.fix_round < limit) return true;
  return isPerson(c, actor) && t.fix_round === limit;
}

/** The project's fix round limit. */
export function workMaxFixRounds(db: ProjectDb): number {
  return read(db, limitTx);
}

/**
 * Set the project's fix round limit (MIN_FIX_ROUNDS to MAX_FIX_ROUNDS); an
 * admin only. The value is checked by the escalation setting's own schema,
 * so every limit `GET` can report is one `PUT` takes back.
 */
export function workSetMaxFixRounds(db: ProjectDb, n: number, by: string): number {
  if (!Number.isInteger(n) || !settings.check(KEY, n + 1).ok)
    throw rule(`Give from ${MIN_FIX_ROUNDS} to ${MAX_FIX_ROUNDS} fix rounds.`);
  return write(db, (c) =>
    immediate(c, (tx) => {
      setProjectSettingTx(tx, KEY, n + 1, by, now(db));
      return n;
    }),
  );
}

/** The criteria the last review of `t` found not met, while `t` waits for a person in Review. */
export function workOpenCriteria(db: ProjectDb, t: Ticket): review.Criterion[] {
  if (t.state !== "review" || !personMayAct(t.waits)) return [];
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
