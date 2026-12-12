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
          WHERE state='working' AND branch IS NOT NULL AND branch_made_at IS NOT NULL ORDER BY seq`,
      )
      .all()
      .filter((g) => sameRepo(groupRepoTx(c, g.id), repo))
      .map(({ code, branch }) => ({ code, branch })),
  );
}

function pendingTx(c: Database, repo: string): (PendingBranch & { id: string })[] {
  return c
    .query<{ id: string; code: string; branch: string }, []>(
      `SELECT id, code, branch FROM request_groups
        WHERE state='working' AND branch IS NOT NULL AND branch_made_at IS NULL ORDER BY seq`,
    )
    .all()
    .filter((g) => sameRepo(groupRepoTx(c, g.id), repo));
}

/**
 * The code of the first group of `repo` still without its branch that has a
 * Request in chat group `chat`; null when there is none. It tells that
 * group's Queue there is a branch to make.
 */
export function pendingBranchIn(c: Database, repo: string, chat: string): string | null {
  const has = inChat(c, chat);
  return pendingTx(c, repo).find((g) => has(g.id))?.code ?? null;
}

/**
 * The code of the first started group of `repo` with a Request in chat group
 * `chat` whose made branch the Queue last measured behind the base; null when
 * there is none. queue/branches lists it among the made branches, and the
 * Queue brings it up to date with the base.
 */
export function behindBranchIn(c: Database, repo: string, chat: string): string | null {
  const has = inChat(c, chat);
  return (
    c
      .query<{ id: string; code: string }, []>(
        `SELECT id, code FROM request_groups
          WHERE state='working' AND branch IS NOT NULL AND branch_made_at IS NOT NULL AND behind>0
          ORDER BY seq`,
      )
      .all()
      .find((g) => sameRepo(groupRepoTx(c, g.id), repo) && has(g.id))?.code ?? null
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
 * count or its base differs from what was kept (the revision of the group does not move: a person
 * may be acting on the card).
 */
export function branchBehind(
  db: ProjectDb,
  repo: string,
  code: string,
  behind: number,
  base: string,
): boolean | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const g = tx
        .query<{ id: string; behind: number | null; behind_base: string | null }, [string]>(
          `SELECT id, behind, behind_base FROM request_groups
            WHERE code=?1 COLLATE NOCASE AND branch IS NOT NULL AND branch_made_at IS NOT NULL`,
        )
        .get(code);
      if (g === null || !sameRepo(groupRepoTx(tx, g.id), repo)) return null;
      tx.query("UPDATE request_groups SET behind=?2, behind_at=?3, behind_base=?4 WHERE id=?1").run(
        g.id,
        behind,
        now(db),
        base,
      );
      // Up to date with the base: a Ticket that waited for the lead on a conflict goes on.
      const freed = behind === 0 ? groupConflictClearedTx(tx, g.id, now(db)) : 0;
      return g.behind !== behind || g.behind_base !== base || freed > 0;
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
        .query<{ id: string; code: string; branch: string }, [string]>(
          `SELECT id, code, branch FROM request_groups
            WHERE code=?1 COLLATE NOCASE AND state='working' AND branch IS NOT NULL
              AND branch_made_at IS NULL`,
        )
        .get(code);
      if (g === null || !sameRepo(groupRepoTx(tx, g.id), repo)) return false;
      // The remote held a branch of that name made by someone else: the Queue made the group's
      // branch under a name that carries the project, and the group lands there from now on.
      const own = branch !== undefined && branch !== g.branch && groups.ownBranch(g.code, branch);
      const at = now(db);
      tx.query(
        "UPDATE request_groups SET branch=?3, branch_made_at=?2, rev=rev+1, updated_at=?2 WHERE id=?1",
      ).run(g.id, at, own ? (branch as string) : g.branch);
      return true;
    }),
  );
}
