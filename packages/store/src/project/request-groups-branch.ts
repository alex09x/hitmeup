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
import { groups } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { groupConflictClearedTx } from "./queue-group-conflict.ts";
import { consolidationOf, freeToChange } from "./request-groups-consolidation.ts";
import { mergeResetTx } from "./request-groups-merge.ts";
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
          WHERE ${workingOr("request_groups")} AND branch IS NOT NULL AND branch_made_at IS NOT NULL
            AND ${freeToChange("id")} ORDER BY seq`,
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
 * The code of the first started group of `repo` with a Request in chat group `chat` whose made
 * branch needs a Queue pass: it was reported behind the base, or the commit of the base it was
 * measured against is not known (a row from before the column, a Queue that does not send it),
 * or is not the base head the server knows (`ci_base`) now. A count of 0 measured at the current
 * head needs no pass; the base moving (or the count being above 0) wakes the Queue again. A repo
 * whose base head the server does not know (no CI report yet) cannot prove the measured commit
 * current, so its made branches keep waking the Queue, as before.
 */
export function behindBranchIn(c: Database, repo: string, chat: string): string | null {
  const has = inChat(c, chat);
  const head =
    c
      .query<{ head_sha: string }, [string]>(
        "SELECT head_sha FROM ci_base WHERE repo=?1 COLLATE NOCASE",
      )
      .get(repo)?.head_sha ?? null;
  return (
    c
      .query<
        {
          id: string;
          code: string;
          behind: number | null;
          behind_commit: string | null;
          merge_state: string;
        },
        []
      >(
        `SELECT id, code, behind, behind_commit, merge_state FROM request_groups
          WHERE branch_made_at IS NOT NULL AND ((${workingOr("request_groups")} AND ${freeToChange("id")})
            OR (merge_state='ready' AND id IN (SELECT target_id FROM request_group_consolidations)))
          ORDER BY seq`,
      )
      .all()
      .find(
        (g) =>
          (g.merge_state === "ready" ||
            g.behind === null ||
            g.behind > 0 ||
            g.behind_commit === null ||
            g.behind_commit !== head) &&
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
            behind: number | null;
            behind_base: string | null;
            behind_commit: string | null;
          },
          [string]
        >(
          `SELECT id, behind, behind_base, behind_commit FROM request_groups
            WHERE code=?1 COLLATE NOCASE AND branch IS NOT NULL AND branch_made_at IS NOT NULL`,
        )
        .get(code);
      if (g === null || !sameRepo(groupRepoTx(tx, g.id), repo)) return null;
      if (consolidationOf(tx, g.id) !== null) return false;
      tx.query(
        "UPDATE request_groups SET behind=?2, behind_at=?3, behind_base=?4, behind_commit=?5 WHERE id=?1",
      ).run(g.id, behind, now(db), base, measured);
      // Up to date with the base: a Ticket that waited for the lead on a conflict goes on, and
      // the group's merge Run state and its failed attempts reset.
      const freed = behind === 0 ? groupConflictClearedTx(tx, g.id, now(db)) : 0;
      const reset = behind === 0 && mergeResetTx(tx, g.id, now(db));
      return (
        g.behind !== behind ||
        g.behind_base !== base ||
        g.behind_commit !== measured ||
        freed > 0 ||
        reset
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
