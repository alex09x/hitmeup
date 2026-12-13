/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Requeue (no Rust counterpart): a person gives an accepted Ticket that waits
// for the lead because of its group back to the Queue, without Review. Its
// acceptance is kept; only the wait and its note go. The group cause is the
// group conflict note, or a group that is not ended and waits on a merge-refused
// reason. A plain lead wait (failed Runs, say) is not touched.

import type { Database } from "bun:sqlite";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { writeTx } from "./messages.ts";
import { CONFLICT_NOTE } from "./queue-group-conflict.ts";
import { groupIdOfTx } from "./request-groups.ts";
import { atRev, type By, changedTx, logTx, type Post, type Ticket, ticketTx } from "./work.ts";
import { rule, senderTx } from "./work-sender.ts";

/** The entry of the journal a requeue writes. */
export const REQUEUED = "requeued";

/** Why Ticket `t` may not be requeued, in words; null when it may. */
export function requeueRefusalTx(c: Database, t: Ticket): string | null {
  if (t.state !== "accepted") return "Only an accepted Ticket is put back in the Queue.";
  if (t.waits !== "lead") return "The Ticket does not wait for the lead.";
  const groupId = groupIdOfTx(c, t.request_id);
  const g =
    groupId === null
      ? null
      : c
          .query<{ state: string; merge_refused: string | null }, [string]>(
            "SELECT state, merge_refused FROM request_groups WHERE id=?1",
          )
          .get(groupId);
  const cause =
    g !== null &&
    g.state !== "done" &&
    ((t.note ?? "").startsWith(CONFLICT_NOTE) || g.merge_refused !== null);
  return cause
    ? null
    : "Its wait for the lead has nothing to do with a group: the lead settles it.";
}

/**
 * Put Ticket `id` (at `ifRev`) back in the Queue: no wait, no note, still
 * accepted. A refused one changes nothing.
 */
export function workRequeueTicket(
  db: ProjectDb,
  id: string,
  ifRev: number,
  by: By,
  post: Post,
): Ticket {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const t = ticketTx(tx, id);
      if (t === null) throw new StoreError({ kind: "not_found" });
      atRev(t.rev, ifRev);
      senderTx(tx, db.projectId, t.chat_id, by, t.request_seq);
      const why = requeueRefusalTx(tx, t);
      if (why !== null) throw rule(why);
      writeTx(db, tx, post.msg, [], post.recipients, post.limits);
      tx.query(
        "UPDATE work_tickets SET waits=NULL, note=NULL, rev=rev+1, updated_at=?2 WHERE id=?1",
      ).run(t.id, by.now);
      logTx(
        tx,
        "ticket",
        t.id,
        t.rev + 1,
        REQUEUED,
        by.actor,
        ["accepted", "accepted"],
        null,
        post.msg.id,
        by.now,
      );
      changedTx(tx, "ticket", t.id, t.chat_id, "accepted", t.rev + 1, by.now);
      const out = ticketTx(tx, t.id);
      if (out === null) throw new StoreError({ kind: "not_found" });
      return out;
    }),
  );
}
