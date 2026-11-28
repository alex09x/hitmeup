/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// When no independent reviewer can take a candidate any more (hitmeup-store
// project/review_roster.rs): its open review intent is retired and the
// Ticket waits for a person, with one line and one journal entry.

import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { now as clockNow, type ProjectDb } from "./index.ts";
import { report } from "./queue.ts";
import { type By, type Post, ticketTx } from "./work.ts";
import { candidateTx, hasReviewer } from "./work-review.ts";
import { lineTx } from "./work-run-end.ts";

/**
 * Retire Ticket `id`'s open review intent when, at revision `rev`, it waits
 * in Review with no holder and no reviewer can take its candidate; whether
 * it did.
 */
export function reviewRosterChanged(
  db: ProjectDb,
  id: string,
  rev: number,
  by: By,
  post: Post | null,
  max: number,
): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const t = ticketTx(tx, id);
      if (t === null) throw new StoreError({ kind: "not_found" });
      if (t.rev !== rev || t.state !== "review" || t.waits === "person" || t.holder !== null)
        return false;
      const build = candidateTx(tx, t);
      if (build === null || hasReviewer(tx, db.projectId, t, build, clockNow(db))) return false;
      const { changes } = tx
        .query(
          `UPDATE work_dispatch SET state='retired',ended_at=?2
           WHERE ticket_id=?1 AND purpose='review' AND state='open'`,
        )
        .run(id, by.now);
      if (changes === 0) return false;
      tx.query("UPDATE work_tickets SET waits='person',rev=rev+1,updated_at=?2 WHERE id=?1").run(
        id,
        by.now,
      );
      const body = "No independent reviewer can take this candidate. A person reviews it.";
      const line = post === null ? null : lineTx(db, tx, post, body, max);
      report(tx, { ...t, rev: t.rev + 1 }, by, "review_waits_for_person", "review", line);
      return true;
    }),
  );
}
