/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Who accepted a candidate: read from the journal of its Ticket, not guessed
// from the candidate's own facts.

import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";

/**
 * Whether a person (an active human principal) moved Ticket `ticket` to Accepted with
 * candidate `candidate` as its accepted build. The latest move to Accepted counts, and only if
 * it came after the candidate existed; an automatic acceptance by a review has no human actor.
 */
export function workPersonAccepted(db: ProjectDb, ticket: string, candidate: string): boolean {
  return read(db, (c) => {
    const held = c
      .query<{ n: number }, [string, string]>(
        `SELECT COUNT(*) AS n FROM work_tickets WHERE id=?1 AND accepted_candidate_id=?2`,
      )
      .get(ticket, candidate);
    if ((held?.n ?? 0) === 0) return false;
    const by = c
      .query<{ actor_id: string; created_at: number }, [string]>(
        `SELECT actor_id, created_at FROM work_log
          WHERE item_kind='ticket' AND item_id=?1 AND op='moved' AND to_state='accepted'
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(ticket);
    const run = c
      .query<{ created_at: number }, [string]>("SELECT created_at FROM work_runs WHERE id=?1")
      .get(candidate);
    if (by === null || run === null || by.created_at < run.created_at) return false;
    return (
      c
        .query("SELECT 1 FROM principals WHERE id=?1 AND kind='human' AND removed_at IS NULL")
        .get(by.actor_id) !== null
    );
  });
}
