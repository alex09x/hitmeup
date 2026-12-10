/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Run branches (`hmu/<ticket>/<run>`) a closed Request left in a
// repository, for the Queue that removes them (no Rust counterpart).
// - A Request is closed when it landed in main, or, in a group, when the group
//   is released (`done`). Nothing is listed for an open Request, so the
//   branches of its cancelled or replaced Tickets wait for the whole Request.
// - A branch that a landing Ticket (accepted, or in the Queue and not yet
//   landed) still refers to as its candidate is `held`, with the Ticket that
//   holds it; once that Ticket has landed it is not held.
// - A Request the Queue reported cleaned for the repository is not listed again.

import type { runClean } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { rule } from "./work-sender.ts";

const HEADS = "refs/heads/";
/** Refs under `hmu/` that are not the branches of a Run. */
const NOT_RUN = ["hmu/group/", "hmu/queue/", "hmu/delegation/"];

/** SQL: the Ticket that holds the Run whose id is `runId`, or NULL. */
const heldBy = (runId: string) => `(SELECT min(h.code || '#' || h.n) FROM (
                 SELECT r2.code AS code, t2.n AS n
                   FROM work_tickets t2 JOIN work_requests r2 ON r2.id=t2.request_id
                  WHERE t2.state IN ('accepted','queue') AND t2.accepted_candidate_id=${runId}
                 UNION
                 SELECT r3.code, t3.n
                   FROM work_queue q
                   JOIN work_tickets t3 ON t3.id=q.ticket_id
                   JOIN work_requests r3 ON r3.id=t3.request_id
                  WHERE q.candidate_id=${runId} AND q.phase IN ('waiting','checking','landing','unknown')
               ) h)`;

const CLOSED = `((gi.group_id IS NULL AND r.state='done') OR g.state='done')`;

interface RequestRow {
  id: string;
  code: string;
  closed_by: runClean.ClosedRequest["closed_by"];
}

interface RunRow {
  ticket: string;
  ticket_state: string;
  run: string;
  ref: string;
  held_by: string | null;
}

/** The branch of a Run ref, or null when the ref is not a Run branch. */
function runBranch(ref: string): string | null {
  const b = ref.startsWith(HEADS) ? ref.slice(HEADS.length) : ref;
  if (!b.startsWith("hmu/") || NOT_RUN.some((p) => b.startsWith(p))) return null;
  return b;
}

/** The closed Requests with Run branches in `repo` that the Queue has not reported cleaned. */
export function closedRunBranches(db: ProjectDb, repo: string): runClean.ClosedRequest[] {
  return read(db, (c) => {
    const requests = c
      .query<RequestRow, [string]>(
        `SELECT r.id AS id, r.code AS code,
                CASE WHEN gi.group_id IS NULL THEN 'landed' ELSE 'group_released' END AS closed_by
           FROM work_requests r
           LEFT JOIN request_group_items gi ON gi.request_id=r.id
           LEFT JOIN request_groups g ON g.id=gi.group_id
          WHERE ${CLOSED}
            AND NOT EXISTS (SELECT 1 FROM work_branches_cleaned x
                             WHERE x.request_id=r.id AND x.repo=?1 COLLATE NOCASE)
          ORDER BY r.created_at, r.id`,
      )
      .all(repo);
    const runs = c.query<RunRow, [string, string]>(
      `SELECT r.code || '#' || t.n AS ticket, t.state AS ticket_state, u.id AS run, u.ref AS ref,
              ${heldBy("u.id")} AS held_by
         FROM work_runs u
         JOIN work_tickets t ON t.id=u.ticket_id
         JOIN work_requests r ON r.id=t.request_id
        WHERE t.request_id=?1 AND u.repo=?2 COLLATE NOCASE
          AND u.ref IS NOT NULL AND u.state<>'claimed'
        ORDER BY t.n, u.fence`,
    );
    const out: runClean.ClosedRequest[] = [];
    for (const q of requests) {
      const branches: runClean.RunBranch[] = [];
      for (const u of runs.all(q.id, repo)) {
        const branch = runBranch(u.ref);
        if (branch === null) continue;
        branches.push({
          ticket: u.ticket,
          ticket_state: u.ticket_state,
          run: u.run,
          branch,
          held: u.held_by !== null,
          held_by: u.held_by,
        });
      }
      if (branches.length > 0) out.push({ request: q.code, closed_by: q.closed_by, branches });
    }
    return out;
  });
}

/**
 * The Queue of `repo` reports Request `code` cleaned: it is not listed for the
 * repository again. A Request that is not closed, or still has a held branch, is refused (`work_rule`); one
 * reported already changes nothing (`false`); an unknown Request is refused too.
 */
export function reportCleaned(db: ProjectDb, repo: string, code: string, actor: string): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const r = tx
        .query<{ id: string; closed: number }, [string]>(
          `SELECT r.id AS id, CASE WHEN ${CLOSED} THEN 1 ELSE 0 END AS closed
             FROM work_requests r
             LEFT JOIN request_group_items gi ON gi.request_id=r.id
             LEFT JOIN request_groups g ON g.id=gi.group_id
            WHERE r.code=?1 COLLATE NOCASE`,
        )
        .get(code);
      if (r === null) throw rule(`There is no Request ${code}.`);
      if (r.closed === 0)
        throw rule("The branches of a Request are cleaned only after it is closed.");
      const held = tx
        .query<{ n: number }, [string, string]>(
          `SELECT count(*) AS n FROM work_runs u JOIN work_tickets t ON t.id=u.ticket_id
            WHERE t.request_id=?1 AND u.repo=?2 COLLATE NOCASE
              AND u.ref IS NOT NULL AND u.state<>'claimed' AND ${heldBy("u.id")} IS NOT NULL`,
        )
        .get(r.id, repo);
      if ((held?.n ?? 0) > 0)
        throw rule(
          "A branch of the Request is still held; it stays listed until it can be cleaned.",
        );
      const res = tx
        .query(
          `INSERT OR IGNORE INTO work_branches_cleaned(request_id, repo, cleaned_at, cleaned_by)
           VALUES (?1, ?2, ?3, ?4)`,
        )
        .run(r.id, repo, now(db), actor);
      return res.changes > 0;
    }),
  );
}
