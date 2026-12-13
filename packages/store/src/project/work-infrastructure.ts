/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import type { Database } from "bun:sqlite";
import type { Ticket } from "./work.ts";
import { INFRASTRUCTURE_NOTE, openTx } from "./work-dispatch.ts";
import { retireIntent } from "./work-review.ts";
import type { Run } from "./work-runs.ts";

const RETRY_MS = 30_000;

/** Release the claim and retry the same purpose and candidate after a short pause. */
export function retryInfrastructure(
  c: Database,
  ticket: Ticket,
  run: Run,
  end: { why: string },
  now: number,
): [string, boolean, null, null] {
  const state = run.purpose === "review" ? "review" : "ready";
  retireIntent(c, ticket, now);
  c.query(
    `UPDATE work_tickets SET state=?2, waits=NULL, holder=NULL, rev=rev+1, updated_at=?3,
           note=?4 WHERE id=?1`,
  ).run(ticket.id, state, now, INFRASTRUCTURE_NOTE + end.why);
  openTx(c, ticket.id, ticket.rev + 1, run.purpose, now + RETRY_MS, run.rebase === 1);
  return [state, false, null, null];
}
