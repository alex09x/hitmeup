/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The rerun hold of a repository's base branch (no Rust counterpart). When the
// worker's CI watcher finds the head of the base red, it first reruns the
// failed jobs of that commit once, and while the rerun runs it reports
// 'rerun' for the head. The store keeps one hold row per repository: while it
// stands for the branch and was refreshed within `CI_RERUN_HOLD_MS`, the Queue
// admits, claims and lands no Ticket of that base, whatever the kept state is.
// The next green or red report of the repository removes the hold (ci-base.ts,
// in its transaction); a hold the watcher stops refreshing lapses by itself,
// so a dead watcher cannot stop the Queue for good. The ci_base row is not
// changed by a hold.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";

/** How long a hold stands after its last refresh (unix ms): 30 minutes. */
export const CI_RERUN_HOLD_MS = 30 * 60 * 1000;

/** The head of base `branch` of repository `repo` whose failed jobs are being rerun. */
export interface CiRerun {
  repo: string;
  branch: string;
  head_sha: string;
  /** When the watcher last reported the rerun (unix ms). */
  refreshed_at: number;
}

/** A 'rerun' report: the base branch and its head. */
export interface CiRerunReport {
  repo: string;
  branch: string;
  head_sha: string;
}

/** What a 'rerun' report did: the hold, and whether it was new (none stood for this head before). */
export interface CiRerunOutcome {
  hold: CiRerun;
  fresh: boolean;
}

/** The hold row of repository `repo`, active or not, or null. */
export const rerunTx = (c: Database, repo: string): CiRerun | null =>
  c
    .query<CiRerun, [string]>(
      "SELECT repo, branch, head_sha, refreshed_at FROM ci_base_rerun WHERE repo=?1",
    )
    .get(repo);

/** Whether hold `h` still stands at `now` (refreshed within the limit). */
const live = (h: CiRerun, now: number): boolean => now - h.refreshed_at <= CI_RERUN_HOLD_MS;

/** The hold that stops the Queue on base `branch` of repository `repo` at `now`, or null. */
export function ciRerunHold(
  c: Database,
  repo: string,
  branch: string,
  now: number,
): CiRerun | null {
  const h = rerunTx(c, repo);
  return h === null || h.branch !== branch || !live(h, now) ? null : h;
}

/** The hold of repository `repo`'s base `branch` standing at `now`, or null. */
export const ciRerunning = (db: ProjectDb, repo: string, branch: string, now: number) =>
  read(db, (c) => ciRerunHold(c, repo, branch, now));

/** Why the Queue waits while hold `h` stands. */
export function ciRerunReason(h: CiRerun): string {
  return `The failed jobs of base head ${h.head_sha} of branch ${h.branch} are being rerun once. The Queue continues when that settles.`;
}

/** Remove the hold of repository `repo` (a green or red report settles it); true when there was one. */
export function dropRerunTx(c: Database, repo: string): boolean {
  return c.query("DELETE FROM ci_base_rerun WHERE repo=?1").run(repo).changes > 0;
}

/**
 * Record a 'rerun' report: make or refresh the hold of the repository and
 * change nothing else (no state row, no Request). It is fresh when no hold
 * stood for the same branch and head at `now`.
 */
export function ciRerunReport(db: ProjectDb, rep: CiRerunReport, now: number): CiRerunOutcome {
  return write(db, (c) =>
    immediate(c, (tx): CiRerunOutcome => {
      const prev = rerunTx(tx, rep.repo);
      const fresh =
        prev === null ||
        prev.branch !== rep.branch ||
        prev.head_sha !== rep.head_sha ||
        !live(prev, now);
      tx.query(
        `INSERT INTO ci_base_rerun(repo, branch, head_sha, refreshed_at) VALUES (?1,?2,?3,?4)
         ON CONFLICT(repo) DO UPDATE SET branch=excluded.branch, head_sha=excluded.head_sha,
           refreshed_at=excluded.refreshed_at`,
      ).run(rep.repo, rep.branch, rep.head_sha, now);
      const hold = {
        repo: rep.repo,
        branch: rep.branch,
        head_sha: rep.head_sha,
        refreshed_at: now,
      };
      return { hold, fresh };
    }),
  );
}
