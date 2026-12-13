/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The branch of a group, made when the group starts (no Rust counterpart).
// The store cannot reach the remote: the Queue device of the group's
// repository asks which started groups have no branch yet, makes each from
// the repository base, and reports it made. Until then the Requests of the
// group wait (request-groups-order.ts). Making a branch that is already there
// and reporting it again change nothing, so a Queue that stopped between the
// two steps finishes them after a restart.

import type { Database } from "bun:sqlite";
import { GROUP_BRANCH_RECHECK_MS, groups } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { CONFLICT_NOTE, conflictWaitsSql, upToDateTx } from "./queue-group-conflict.ts";
import { consolidationOf, freeToChange } from "./request-groups-consolidation.ts";
import { journalTx } from "./request-groups-journal.ts";
import { baseHead } from "./request-groups-refusal.ts";
import { workingOr } from "./request-groups-wait.ts";

/** A started group whose branch the Queue has still to make. */
export interface PendingBranch {
  code: string;
  branch: string;
}

/**
 * The repository binding of group `groupId`: the one the poll of its first
 * Request came from, else the project's only repository; null when neither
 * says (the group then has no Queue to make its branch).
 */
export function groupRepoTx(c: Database, groupId: string): string | null {
  const polled = c
    .query<{ binding: string }, [string]>(
      `SELECT b.binding AS binding
         FROM request_group_items i
         JOIN intake_batch_items bi ON bi.request_id=i.request_id
         JOIN intake_batches b ON b.id=bi.batch_id
        WHERE i.group_id=?1 ORDER BY i.position LIMIT 1`,
    )
    .get(groupId);
  if (polled !== null) return polled.binding;
  const all = c.query<{ name: string }, []>("SELECT name FROM work_repos LIMIT 2").all();
  return all.length === 1 ? (all[0]?.name ?? null) : null;
}

const sameRepo = (a: string | null, b: string) => a !== null && a.toLowerCase() === b.toLowerCase();

const waitingOnRefusal = "(state='waiting_for_person' AND merge_refused IS NOT NULL)";

// A refusal can also pause a merging group. Its branch still needs to follow the base.
const followsBase = `(${workingOr("request_groups")}
  OR (${waitingOnRefusal} AND merge_refused_merging IS NOT NULL AND wait_reason IS NOT NULL))
  AND ${freeToChange("id")}`;

/** The started groups of repository `repo` whose branch is not made yet, in the order they were made. */
export function pendingBranches(db: ProjectDb, repo: string): PendingBranch[] {
  return read(db, (c) => pendingTx(c, repo).map(({ code, branch }) => ({ code, branch })));
}

/** The started groups of repository `repo` whose branch is made: the branches that follow the base. */
export function madeBranches(db: ProjectDb, repo: string): PendingBranch[] {
  return read(db, (c) =>
    c
      .query<{ id: string; code: string; branch: string }, []>(
        `SELECT id, code, branch FROM request_groups
          WHERE ${followsBase} AND branch IS NOT NULL AND branch_made_at IS NOT NULL
          ORDER BY seq`,
      )
      .all()
      .filter((g) => sameRepo(groupRepoTx(c, g.id), repo))
      .map(({ code, branch }) => ({ code, branch })),
  );
}

function pendingTx(c: Database, repo: string): (PendingBranch & { id: string })[] {
  return c
    .query<{ id: string; code: string; branch: string | null }, []>(
      `SELECT id, code, branch FROM request_groups
        WHERE branch_made_at IS NULL AND ((state='working' AND branch IS NOT NULL)
          OR id IN (SELECT target_id FROM request_group_consolidations)) ORDER BY seq`,
    )
    .all()
    .map((g) => ({ ...g, branch: g.branch ?? groups.branchOf(g.code) }))
    .filter((g) => sameRepo(groupRepoTx(c, g.id), repo));
}

/**
 * A working group of `repo` in `chat` needs a Queue pass. Even a reported
 * zero behind count cannot prove that the remote base has not moved since.
 */
export function pendingBranchIn(c: Database, repo: string, chat: string): string | null {
  const has = inChat(c, chat);
  return pendingTx(c, repo).find((g) => has(g.id))?.code ?? null;
}

/**
 * The first group of `repo` in chat `chat` whose made branch needs a Queue pass. An unknown
 * measurement or one that differs from the known base head (`ci_base`) wakes the Queue.
 * A positive count at the current head also wakes it for ordinary working branches. For a
 * merge-refused wait or a working group with conflict Tickets waiting for the lead, a
 * current-head count is measured again once it is older than GROUP_BRANCH_RECHECK_MS at
 * `at` (unix ms), including a count of zero. Ready merges can also need a Queue pass.
 */
export function behindBranchIn(c: Database, repo: string, chat: string, at: number): string | null {
  const has = inChat(c, chat);
  const head = baseHead(c, repo);
  const due = at - GROUP_BRANCH_RECHECK_MS;
  return (
    c
      .query<
        {
          id: string;
          code: string;
          behind: number | null;
          behind_at: number | null;
          behind_commit: string | null;
          merge_state: string;
          rechecks: number;
        },
        [string]
      >(
        `SELECT id, code, behind, behind_at, behind_commit, merge_state,
                (${waitingOnRefusal}
                  OR (state='working' AND ${conflictWaitsSql("request_groups", 1)})) AS rechecks
           FROM request_groups
          WHERE branch_made_at IS NOT NULL AND ((${followsBase})
            OR (merge_state='ready' AND id IN (SELECT target_id FROM request_group_consolidations)))
          ORDER BY seq`,
      )
      .all(CONFLICT_NOTE)
      .find(
        (g) =>
          (g.merge_state === "ready" ||
            g.behind === null ||
            g.behind_commit === null ||
            g.behind_commit !== head ||
            (g.rechecks === 1 ? g.behind_at === null || g.behind_at < due : g.behind > 0)) &&
          sameRepo(groupRepoTx(c, g.id), repo) &&
          has(g.id),
      )?.code ?? null
  );
}

/** Whether a group has a Request in chat group `chat`. */
function inChat(c: Database, chat: string): (group: string) => boolean {
  const has = c.query(
    `SELECT 1 FROM request_group_items i JOIN work_requests r ON r.id=i.request_id
      WHERE i.group_id=?1 AND r.chat_id=?2`,
  );
  return (group) => has.get(group, chat) !== null;
}

/**
 * The Queue reports how many commits of `base` the branch of group `code` lacks, measured after
 * its attempt to bring the branch up to date; a later report replaces the earlier one. null: the
 * group is not one of `repo` or has no made branch, so nothing is kept. Otherwise whether the
 * count, its base or the measured commit differs from what was kept (the revision of the group
 * does not move: a person may be acting on the card). `commit` is the commit of the base the
 * count was measured against; without it the Queue hint keeps waking for the branch.
 * Only a count of 0 measured at the base head the server knows (`ci_base`) proves the branch up
 * to date: its merge state and reason reset, so a group that waited on the reason goes on in its
 * phase with no person, and its conflict Tickets go back to the Queue (a journal entry says so).
 * A count above 0, or a 0 measured at another commit or at none, frees and lifts nothing.
 */
export function branchBehind(
  db: ProjectDb,
  repo: string,
  code: string,
  behind: number,
  base: string,
  commit?: string | null,
): boolean | null {
  const measured = commit ?? null;
  return write(db, (c) =>
    immediate(c, (tx) => {
      const g = tx
        .query<
          {
            id: string;
            code: string;
            behind: number | null;
            behind_base: string | null;
            behind_commit: string | null;
          },
          [string]
        >(
          `SELECT id, code, behind, behind_base, behind_commit FROM request_groups
            WHERE code=?1 COLLATE NOCASE AND branch IS NOT NULL AND branch_made_at IS NOT NULL`,
        )
        .get(code);
      if (g === null || !sameRepo(groupRepoTx(tx, g.id), repo)) return null;
      if (consolidationOf(tx, g.id) !== null) return false;
      const at = now(db);
      tx.query(
        "UPDATE request_groups SET behind=?2, behind_at=?3, behind_base=?4, behind_commit=?5 WHERE id=?1",
      ).run(g.id, behind, at, base, measured);
      // Up to date with the current base head: a Ticket that waited for the lead on a conflict
      // goes on, the group's merge Run state, its failed attempts and its merge reason reset.
      const fresh = behind === 0 && measured !== null && measured === baseHead(tx, repo);
      const up = fresh ? upToDateTx(tx, g.id, at) : { freed: 0, reset: false, left: false };
      if (up.left || up.freed > 0) {
        const state = tx
          .query<{ state: string }, [string]>("SELECT state FROM request_groups WHERE id=?1")
          .get(g.id)?.state;
        const body = { group: g.code, behind: 0, commit: measured, freed: up.freed, state };
        journalTx(tx, g.id, "group_released", null, body, at);
      }
      return (
        g.behind !== behind ||
        g.behind_base !== base ||
        g.behind_commit !== measured ||
        up.freed > 0 ||
        up.reset
      );
    }),
  );
}

/**
 * The Queue reports the branch of group `code` made (it holds `repo`'s base
 * as it was). Whether this call recorded it: false when the group is not one
 * of `repo`, is not started or has it recorded already.
 */
export function branchMade(db: ProjectDb, repo: string, code: string, branch?: string): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const g = tx
        .query<{ id: string; code: string; branch: string | null }, [string]>(
          `SELECT id, code, branch FROM request_groups
            WHERE code=?1 COLLATE NOCASE AND branch_made_at IS NULL
              AND ((state='working' AND branch IS NOT NULL)
                OR id IN (SELECT target_id FROM request_group_consolidations))`,
        )
        .get(code);
      if (g === null || !sameRepo(groupRepoTx(tx, g.id), repo)) return false;
      // The remote held a branch of that name made by someone else: the Queue made the group's
      // branch under a name that carries the project, and the group lands there from now on.
      const expected = g.branch ?? groups.branchOf(g.code);
      const made = branch !== undefined && groups.ownBranch(g.code, branch) ? branch : expected;
      const at = now(db);
      tx.query(
        "UPDATE request_groups SET branch=?3, branch_made_at=?2, rev=rev+1, updated_at=?2 WHERE id=?1",
      ).run(g.id, at, made);
      return true;
    }),
  );
}
