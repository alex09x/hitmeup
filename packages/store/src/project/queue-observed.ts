/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Steps of a claimed queue entry that read or end its landing without a new
// check (split from queue-finish.ts): the base already holds the candidate,
// the remote base after a landing intent, and the release of a batch member
// whose chain was cut before its intent was recorded.

import type { Database } from "bun:sqlite";
import { StoreError } from "../error.ts";
import { type Entry, intent, leaveBatchTx } from "./queue.ts";
import { type Applied, finishTicket } from "./queue-finish.ts";
import { requestTx, type Ticket } from "./work.ts";

const gone = () => new StoreError({ kind: "run_gone" });

/** The candidate head is already in the base: Done, without checks or a Review. */
export function contained(c: Database, q: Entry, t: Ticket, base: string, now: number): Applied {
  if (q.phase !== "checking" || intent(q)) throw gone();
  c.query("UPDATE work_queue SET phase='done',observed_sha=?2,lease_until=NULL WHERE id=?1").run(
    q.id,
    base,
  );
  finishTicket(c, t, "done", now);
  return ["done", "done", `Done. The base already contains the candidate, observed at ${base}.`];
}

/** What the remote base shows after a landing intent: landed, cancelled, or the base moved. */
export function observed(
  c: Database,
  q: Entry,
  t: Ticket,
  base: string,
  contains: boolean,
  now: number,
): Applied {
  const head = q.head;
  if (head === null) throw gone();
  // A batch member is released by recovery when its predecessors have landed (the base is then
  // its own old) or its chain was cut; its push is not an exact update of its own, so the guard
  // of a single entry does not hold for it.
  if (q.batch_id === null && q.old === base && base !== head) {
    throw new StoreError({
      kind: "work_rule",
      message: "The original base still holds. Reconcile the exact recorded update.",
    });
  }
  if (base === head || contains) {
    c.query("UPDATE work_queue SET phase='done',observed_sha=?2,lease_until=NULL WHERE id=?1").run(
      q.id,
      base,
    );
    finishTicket(c, t, "done", now);
    return ["done", "done", `Done. The remote base contains ${head}, observed at ${base}.`];
  }
  const request = requestTx(c, t.request_id);
  if (request === null) throw new StoreError({ kind: "not_found" });
  if (q.cancel || request.cancel_pending) {
    c.query(
      "UPDATE work_queue SET phase='retired',observed_sha=?2,lease_until=NULL WHERE id=?1",
    ).run(q.id, base);
    finishTicket(c, t, "cancelled", now);
    return ["cancelled", "retired", "Cancelled. The remote base moved without this candidate."];
  }
  c.query(
    `UPDATE work_queue SET phase='waiting',old_sha=NULL,head_sha=NULL,observed_sha=?2,
        lease_until=NULL,device_id=NULL,refusals=0,problem=NULL WHERE id=?1`,
  ).run(q.id, base);
  leaveBatchTx(c, q.id);
  return ["queue", "waiting", "The base moved. The Queue will rebuild and check the candidate."];
}

/**
 * A batch member whose chain was cut before its landing intent was recorded goes back to
 * waiting: device, lease, old and head cleared (it has none), refusals unchanged, and it leaves
 * its batch. Only an entry in checking that holds the lease takes this step.
 */
export function release(c: Database, q: Entry): Applied {
  if (q.phase !== "checking" || intent(q)) throw gone();
  c.query(
    "UPDATE work_queue SET phase='waiting',device_id=NULL,lease_until=NULL,old_sha=NULL,head_sha=NULL WHERE id=?1",
  ).run(q.id);
  leaveBatchTx(c, q.id);
  return ["queue", "waiting", "Not landing in this batch; the Ticket waits for the next round."];
}
