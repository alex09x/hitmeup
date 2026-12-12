/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The release of one group (no Rust counterpart): the old per-group path. A
// merged group now ends `done` and, with the setting `release_after_group_merge`
// on, waits for a release train (request-groups-train*.ts). A group that was
// `releasing` or waiting for a person for its release when the train came
// (`for_train` 0) keeps this path: one release Run (an agent, under the
// knowledge-base entries of `release_rules_keys`) is claimed, carries the
// release out and reports the steps it did; success ends the group as `done`
// with `released_at`; failure leaves it `waiting_for_person` with the reason,
// and a person's retry sends it `releasing` again (refused while a train of its
// repository is held).
// The steps a Run reported stay in `release_steps`; a retry hands them to the
// next Run as done, so it does not repeat them. A Run that never reports
// (a crash) is not replaced by a new Run: after its time limit and a grace the
// group waits for a person, who retries. A report names the claim (attempt) it
// answers; a report of an older claim changes nothing.

import type { Database } from "bun:sqlite";
import type { groups } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { groupTx, type RequestGroup } from "./request-groups.ts";
import { INTERRUPTED_NOTE, interruptedTx, mergeSteps } from "./request-groups-release-interrupt.ts";
import { releaseRepoTx } from "./request-groups-release-tag.ts";
import { heldTrainTx, legacyRepoTx } from "./request-groups-train-block.ts";
import { effectiveTx, projectSettings } from "./settings.ts";
import { atRev } from "./work.ts";
import { rule } from "./work-sender.ts";
import { adminTx } from "./work-setup.ts";

/** How long after its time limit a claimed Run that said nothing is given up (ms). */
const GRACE_MS = 10 * 60 * 1000;

/** Whether the project releases after a group's merge: its work setting, nothing read from the rules. */
export function releaseOnTx(c: Database): boolean {
  return effectiveTx(c, "release_after_group_merge");
}

/**
 * A merged group with no issue left to close ends `done`: with the setting
 * `release_after_group_merge` on it waits for a release train (`for_train`),
 * otherwise it is done as merged, with no release and no train.
 */
export function finishTx(c: Database, id: string, at: number): void {
  c.query(
    `UPDATE request_groups SET state='done', for_train=?3, rev=rev+1, updated_at=?2
      WHERE id=?1 AND state='merging'`,
  ).run(id, at, releaseOnTx(c) ? 1 : 0);
}

/**
 * When the newest release of a group in repository `repo` finished after
 * `since` (unix ms), or null when none did. Only a release a Run carried out
 * counts (`released_at`); a group that ended as merged does not.
 */
export function lastReleaseTx(c: Database, repo: string, since: number): number | null {
  const rows = c
    .query<{ at: number; branch: string | null; repo: string | null }, [number]>(
      `SELECT released_at AS at, branch, release_repo AS repo FROM request_groups
        WHERE released_at IS NOT NULL AND released_at > ?1 ORDER BY released_at DESC`,
    )
    .all(since);
  return rows.find((g) => (g.repo ?? releaseRepoTx(c, g.branch)) === repo)?.at ?? null;
}

/** What the release Run is given about a group. */
export interface ReleaseJob {
  /** The release of one group (a train's job is `train`). */
  kind: "group";
  code: string;
  branch: string;
  /** The merge commit of the group's PR. */
  merge_sha: string | null;
  pr_url: string | null;
  /** The Run's number (1 for the first; more after a retry). */
  attempt: number;
  requests: { code: string; title: string; issue_number: number | null }[];
  /** The GitHub issues of the group's Requests. */
  issues: number[];
  /** The steps earlier Runs reported as done: not to be repeated. */
  steps: groups.ReleaseStep[];
}

interface Row {
  id: string;
  code: string;
  branch: string | null;
  merge_sha: string | null;
  pr_url: string | null;
  release_attempts: number;
  release_steps: string;
}

const COLS = "id, code, branch, merge_sha, pr_url, release_attempts, release_steps";

/** The claim a Run holds is given up after the release time limit and a grace. */
export const staleBefore = (db: ProjectDb, at: number): number =>
  at - (projectSettings(db).run_limit_release_s * 1000 + GRACE_MS);

const FREE = "state='releasing' AND release_started_at IS NULL AND train_id IS NULL";

/**
 * A claim whose Run said nothing within its time limit and a grace is given up
 * to a person: the group waits (`waiting_for_person`), and no new Run starts by
 * itself, because the old Run may have done steps outside that are not recorded.
 */
export function expireReleases(db: ProjectDb): number {
  const at = now(db);
  const before = staleBefore(db, at);
  const note =
    "The release Run did not report within its time limit. It may have done steps outside that are not recorded: check them, then retry.";
  return write(
    db,
    (c) =>
      c
        .query(
          `UPDATE request_groups SET state='waiting_for_person', release_started_at=NULL,
                release_failed_at=?2, end_note=?3, rev=rev+1, updated_at=?2
          WHERE state='releasing' AND release_started_at IS NOT NULL AND release_started_at < ?1`,
        )
        .run(before, at, note).changes,
  );
}

function jobOf(c: Database, g: Row): ReleaseJob {
  const requests = c
    .query<ReleaseJob["requests"][number], [string]>(
      `SELECT r.code AS code, r.title AS title, r.issue_number AS issue_number
         FROM request_group_items i JOIN work_requests r ON r.id=i.request_id
        WHERE i.group_id=?1 ORDER BY i.position`,
    )
    .all(g.id);
  return {
    kind: "group",
    code: g.code,
    branch: g.branch ?? "",
    merge_sha: g.merge_sha,
    pr_url: g.pr_url,
    attempt: g.release_attempts + 1,
    requests,
    issues: requests.flatMap((r) => (r.issue_number === null ? [] : [r.issue_number])),
    steps: JSON.parse(g.release_steps) as groups.ReleaseStep[],
  };
}

/** The groups waiting for a release Run: releasing, and no Run holds them. */
export function releaseJobs(db: ProjectDb): ReleaseJob[] {
  expireReleases(db);
  return read(db, (c) =>
    c
      .query<Row, []>(`SELECT ${COLS} FROM request_groups WHERE ${FREE} ORDER BY seq`)
      .all()
      .map((g) => jobOf(c, g)),
  );
}

/** What a claim or a report did. */
export interface ReleaseApplied {
  /** False when the call was one already made (or stale) and changed nothing. */
  applied: boolean;
  state: string;
  /** For a claim: the job of the Run that now holds the group. */
  job?: ReleaseJob;
}

/**
 * A release Run claims group `code`: exactly one Run holds a group at a time,
 * so a second claim (another machine, a repeated pass) changes nothing. A claim
 * that names its `attempt` (the job's) applies only when that is still the
 * next one (`release_attempts + 1`): an interrupted report may have consumed it.
 * A claim without an attempt is not fenced.
 */
export function claimRelease(db: ProjectDb, code: string, attempt?: number): ReleaseApplied {
  expireReleases(db);
  const at = now(db);
  return write(db, (c) =>
    immediate(c, (tx) => {
      const g = tx
        .query<Row, [string]>(
          `SELECT ${COLS} FROM request_groups WHERE ${FREE} AND code=?1 COLLATE NOCASE`,
        )
        .get(code);
      if (g === null) {
        const now_ = groupTx(tx, code);
        if (now_ === null) throw new StoreError({ kind: "not_found" });
        return { applied: false, state: now_.state };
      }
      if (attempt !== undefined && attempt !== g.release_attempts + 1)
        return { applied: false, state: "releasing" };
      // The note of an interruption is spent once the next Run holds the group.
      tx.query(
        `UPDATE request_groups SET release_started_at=?2, release_attempts=release_attempts+1,
                end_note=CASE WHEN end_note=?3 THEN NULL ELSE end_note END,
                rev=rev+1, updated_at=?2 WHERE id=?1`,
      ).run(g.id, at, INTERRUPTED_NOTE);
      return { applied: true, state: "releasing", job: jobOf(tx, g) };
    }),
  );
}

const names = (steps: groups.ReleaseStep[]) => steps.map((s) => s.name).join(", ");

/**
 * The release Run reports. Success ends the group (`done`, `released_at`);
 * failure leaves it `waiting_for_person` with the reason. The steps are kept
 * either way. A report when no Run holds the group changes nothing.
 */
export function releaseReport(
  db: ProjectDb,
  code: string,
  report: groups.ReleaseReport,
): ReleaseApplied {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const at = now(db);
      const g = tx
        .query<Row & { state: string; held: number | null }, [string]>(
          `SELECT ${COLS}, state, release_started_at AS held FROM request_groups
            WHERE code=?1 COLLATE NOCASE`,
        )
        .get(code);
      if (g === null) throw new StoreError({ kind: "not_found" });
      if (report.interrupted === true) return interruptedTx(tx, g, report, at);
      // Only the Run that holds the claim reports: a report of an older claim changes nothing.
      if (g.state !== "releasing" || g.held === null || g.release_attempts !== report.attempt)
        return { applied: false, state: g.state };
      const steps = mergeSteps(JSON.parse(g.release_steps) as groups.ReleaseStep[], report.steps);
      let note = `The release failed: ${report.why}${steps.length === 0 ? "" : ` Steps already done (a retry does not repeat them): ${names(steps)}.`} A person retries it.`;
      if (report.ok) note = `Released${steps.length === 0 ? "" : `: ${names(steps)}`}.`;
      const state = report.ok ? "done" : "waiting_for_person";
      tx.query(
        `UPDATE request_groups SET state=?2, release_steps=?3, release_started_at=NULL,
                released_at=?4, release_failed_at=?5, end_note=?6, rev=rev+1, updated_at=?7,
                release_tag=COALESCE(?8, release_tag), release_repo=COALESCE(?9, release_repo)
          WHERE id=?1`,
      ).run(
        g.id,
        state,
        JSON.stringify(steps),
        report.ok ? at : null,
        report.ok ? null : at,
        note.slice(0, 4_000),
        at,
        report.tag ?? null,
        report.tag === undefined ? null : releaseRepoTx(tx, g.branch),
      );
      return { applied: true, state };
    }),
  );
}

/**
 * A person who owns or administers the project retries the failed release of
 * group `key` (at `ifRev` when given): the group is `releasing` again, with the
 * steps already recorded kept.
 */
export function retryRelease(
  db: ProjectDb,
  key: string,
  ifRev: number | null,
  by: string,
): RequestGroup {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      const g = groupTx(tx, key);
      if (g === null) throw rule(`There is no group ${key}.`);
      if (ifRev !== null) atRev(g.rev, ifRev);
      if (g.state !== "waiting_for_person" || g.release_failed_at === null)
        throw rule(`The release of group ${g.code} did not fail (${g.state}).`);
      const held = heldTrainTx(tx, legacyRepoTx(tx, g.id));
      if (held !== null)
        throw rule(
          `The release train ${held} of the same repository is running: retry the release of group ${g.code} once its Run has reported.`,
        );
      tx.query(
        `UPDATE request_groups SET state='releasing', release_failed_at=NULL,
                release_started_at=NULL, end_note=NULL, release_run_url=NULL,
                release_workflow_why=NULL, rev=rev+1, updated_at=?2 WHERE id=?1`,
      ).run(g.id, now(db));
      return groupTx(tx, g.id) as RequestGroup;
    }),
  );
}
