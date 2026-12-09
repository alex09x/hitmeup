/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The automatic path of a Request with the `auto` flag (a trusted author's
// issue, project setting on; no Rust counterpart). Two steps are taken for
// the person: the Request goes into Shaping when it is made, and the plan its
// Coordinator drafted is approved. The third step needs no code of its own:
// a review that marks every criterion met already accepts its Ticket, and an
// accepted Ticket already goes to the Queue. Whatever needs a person (a
// question, a failed Shape Run, an open comment, a draft that no longer fits
// the repository) leaves the Request exactly where it would stop without the
// flag.

import type { Database } from "bun:sqlite";
import { isKind } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import { type By, type Post, type Request, requestTx } from "./work.ts";
import { lineTx } from "./work-run-end.ts";
import { lineOf, record } from "./work-shape.ts";
import { acceptPlan } from "./work-shape-plan.ts";

/** Take the new Request `id` (in Inbox, line `line`) into Shaping, as a person would. */
export function autoShapeTx(tx: Database, id: string, by: By, line: string): void {
  const r = requestTx(tx, id);
  if (r === null || !r.auto || r.state !== "inbox") return;
  record(
    tx,
    r,
    "shaping",
    by,
    "auto_shaping",
    "A trusted author's issue runs automatically.",
    line,
  );
}

/**
 * Approve the draft plan of Request `r` as its Coordinator `by` (`template`
 * gives the lines): its Tickets are made and it goes to Building. A draft that
 * cannot be accepted now stays a draft for a person; whether it was approved.
 */
export function autoBuildTx(
  db: ProjectDb,
  tx: Database,
  r: Request,
  by: By,
  template: Post | null,
  max: number,
): boolean {
  const now = requestTx(tx, r.id);
  if (now === null || !now.auto || now.state !== "shaping" || template === null) return false;
  if (now.cancel_pending || now.approval === "pending" || now.spec === null) return false;
  tx.run("SAVEPOINT work_auto_plan");
  try {
    acceptPlan(db, tx, now, by, template, true);
    tx.query("UPDATE work_requests SET accepted_spec_rev=?2 WHERE id=?1").run(now.id, now.spec_rev);
    const body = `${now.code}: The plan was approved automatically (a trusted author's issue). Building.`;
    const line = lineTx(db, tx, lineOf(template, now.thread_id), body, max);
    record(tx, now, "building", by, "auto_plan", "approved automatically", line);
    tx.run("RELEASE work_auto_plan");
    return true;
  } catch (e) {
    // Nothing of the attempt stays: a person decides on the draft as before.
    tx.run("ROLLBACK TO work_auto_plan; RELEASE work_auto_plan");
    if (isKind(e, "work_rule") || isKind(e, "forbidden") || isKind(e, "not_found")) return false;
    throw e;
  }
}
