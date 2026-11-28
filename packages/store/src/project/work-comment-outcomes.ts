/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a Run answers to the comment batch it was handed (hitmeup-store
// project/work_comments/outcomes.rs): bound to the batch when it is
// claimed, checked when it returns, applied once at its live fenced end.

import type { Database } from "bun:sqlite";
import { type Answer, answersError, canonicalJson, resolve } from "@hitmeup/proto";
import { StoreError } from "../error.ts";
import type { By } from "./work.ts";
import { currentFields, type Kind, parse } from "./work-comment-fields.ts";

const invalid = (message: string) => new StoreError({ kind: "invalid", message });

/** The thread ids of a stored hand-off. */
const handedIds = (handoff: string | null) =>
  (handoff === null ? [] : parse<{ id?: unknown }[]>(handoff)).map((v) =>
    typeof v.id === "string" ? v.id : "",
  );

/** Bind Run `run` to the batch item `item` owes now. */
export function bind(c: Database, item: string, run: string): void {
  c.query(
    "INSERT INTO work_comment_runs(run_id,return_id) SELECT ?2,id FROM work_comment_returns WHERE item_id=?1 AND pending=1",
  ).run(item, run);
}

/** Rejected drafts close their Run without applying answers to unchanged fields. */
export function validateReturn(
  c: Database,
  item: string,
  run: string,
  answers: readonly Answer[],
): void {
  // The next Run still owes this batch; a rejected draft may omit answers.
  if (answers.length === 0) return;
  const input = c
    .query<{ h: string }, [string, string]>(
      `SELECT b.handoff AS h FROM work_comment_runs a JOIN work_comment_returns b ON b.id=a.return_id
         WHERE a.run_id=?1 AND b.item_id=?2 AND b.pending=1`,
    )
    .get(run, item)?.h;
  const why = answersError(answers, handedIds(input ?? null));
  if (why !== undefined) throw invalid(why);
}

/** Apply Run `run`'s answers to its batch; only the live fenced end calls this (a replay returns its receipt before). */
export function finish(
  c: Database,
  kind: Kind,
  item: string,
  run: string,
  by: By,
  answers: readonly Answer[],
): void {
  const batch = c
    .query<{ id: string; handoff: string; pending: number }, [string, string]>(
      `SELECT b.id AS id,b.handoff AS handoff,b.pending AS pending FROM work_comment_runs a
       JOIN work_comment_returns b ON b.id=a.return_id WHERE a.run_id=?1 AND b.item_id=?2`,
    )
    .get(run, item);
  if (batch === null) {
    const why = answersError(answers, []);
    if (why !== undefined) throw invalid(why);
    return;
  }
  if (batch.pending === 0) throw new StoreError({ kind: "run_gone" });
  const why = answersError(answers, handedIds(batch.handoff));
  if (why !== undefined) throw invalid(why);
  const fields = currentFields(c, kind, item);
  for (const a of answers) {
    const anchor =
      a.replacement === undefined || a.replacement === null
        ? undefined
        : resolve(a.replacement, fields.text);
    const binding = anchor === undefined ? null : (fields.versions.get(anchor.target) ?? null);
    c.query(
      "UPDATE work_comment_threads SET disposition=?3, anchor=?4,binding=?5 WHERE item_id=?1 AND id=?2",
    ).run(item, a.id, a.disposition, anchor === undefined ? null : canonicalJson(anchor), binding);
    c.query(
      `INSERT INTO work_comment_messages(thread_id,kind,body,actor_id,disposition,created_at)
           VALUES(?1,'answer',?2,?3,?4,?5)`,
    ).run(a.id, a.reason.trim(), by.actor, a.disposition, by.now);
  }
  c.query("UPDATE work_comment_returns SET pending=0 WHERE id=?1").run(batch.id);
}
