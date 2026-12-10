/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The deploy journal and the decision that a deploy is due (no Rust
// counterpart). A project with the setting `deploy_rule` has its deploys
// written here:
//   deploysDue: decides, from the rule, that a deploy of the project's
//     repository is due and writes it as a `waiting` row. At most one deploy of
//     a repository is open (waiting or running); a call while one is open
//     answers with it and writes nothing.
//   claimDeploy: a worker takes a waiting deploy. The CI state kept in
//     `ci_base` decides: green at that very commit moves the row to `running`
//     for the worker; red, or no report of that commit yet, ends the row as
//     `refused` with the reason and the worker is given nothing to run.
//   listDeploys: the journal, newest first.
// When a deploy is due, by trigger (the commit is the head the CI watcher last
// reported for the repository, and it is never the last deployed commit):
//   landing: that head is green;
//   group_release: a group's release finished in the repository after the last
//     deploy began (a group that ended as merged, with no release, does not count);
//   schedule: the rule's interval has passed since the last deploy finished.
// A commit whose deploy failed or was rolled back is not due again until a new
// commit comes. A commit refused at the claim is due again only when the CI
// state changed after the refusal (a new head, or a switch between red and green),
// so a red base does not fill the journal at every poll.

import type { Database } from "bun:sqlite";
import { type deploy, ulid } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { baseTx, ciReason } from "./ci-base.ts";
import { now, type ProjectDb } from "./index.ts";
import { lastReleaseTx } from "./request-groups-release.ts";
import { effectiveTx } from "./settings.ts";

export const DEPLOY_STATES = [
  "waiting",
  "running",
  "deployed",
  "refused",
  "failed",
  "rolled_back",
] as const;
export type DeployState = (typeof DEPLOY_STATES)[number];

/** One row of the deploy journal. */
export interface Deploy {
  id: string;
  repo: string;
  commit_sha: string;
  trigger_kind: deploy.DeployTrigger;
  state: DeployState;
  /** Why it was refused, failed or rolled back. */
  reason: string | null;
  /** The steps and their output, bounded. */
  log: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  claimed_by: string | null;
  /** The "Fix the deploy" Request a failure opened. */
  fix_request_id: string | null;
}

/** The most rows the journal lists in one call. */
export const DEPLOY_LIST_MAX = 200;

const COLUMNS = `id, repo, commit_sha, trigger_kind, state, reason, log, created_at, started_at,
  finished_at, claimed_by, fix_request_id`;

export const deployTx = (c: Database, id: string): Deploy | null =>
  c.query<Deploy, [string]>(`SELECT ${COLUMNS} FROM deploys WHERE id=?1`).get(id);

/** Deploy `id`, or null. */
export const getDeploy = (db: ProjectDb, id: string): Deploy | null =>
  read(db, (c) => deployTx(c, id));

/** The journal, newest first, at most `limit` rows (1 to DEPLOY_LIST_MAX; 50 by default). */
export function listDeploys(db: ProjectDb, limit = 50): Deploy[] {
  const n = Math.min(Math.max(Math.trunc(limit), 1), DEPLOY_LIST_MAX);
  return read(db, (c) =>
    c
      .query<Deploy, [number]>(
        `SELECT ${COLUMNS} FROM deploys ORDER BY created_at DESC, id DESC LIMIT ?1`,
      )
      .all(n),
  );
}

/** The repository the rule deploys: the rule's own, else the project's only one; null when neither says. */
function ruleRepoTx(c: Database, rule: deploy.DeployRule): string | null {
  if (rule.repo !== undefined) return rule.repo;
  const all = c.query<{ name: string }, []>("SELECT name FROM work_repos LIMIT 2").all();
  return all.length === 1 ? (all[0]?.name ?? null) : null;
}

/**
 * The commit a deploy of `repo` is due for at `at`, or null: the CI head,
 * if the trigger has fired for it and nothing already settled it.
 */
function dueCommitTx(
  c: Database,
  rule: deploy.DeployRule,
  repo: string,
  at: number,
): string | null {
  const base = baseTx(c, repo);
  if (base === null) return null;
  const last = c
    .query<Deploy, [string]>(
      `SELECT ${COLUMNS} FROM deploys WHERE repo=?1 AND state='deployed'
        ORDER BY finished_at DESC, id DESC LIMIT 1`,
    )
    .get(repo);
  if (last?.commit_sha === base.head_sha) return null;
  const tried = c
    .query<{ state: DeployState; finished_at: number | null }, [string, string]>(
      `SELECT state, finished_at FROM deploys WHERE repo=?1 AND commit_sha=?2
        AND state IN ('failed','rolled_back','refused') ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(repo, base.head_sha);
  if (tried?.state === "refused" && base.changed_at <= (tried.finished_at ?? 0)) return null;
  if (tried !== null && tried.state !== "refused") return null;
  switch (rule.trigger) {
    case "landing":
      return base.state === "green" ? base.head_sha : null;
    case "group_release":
      return lastReleaseTx(c, repo, last?.started_at ?? 0) === null ? null : base.head_sha;
    case "schedule": {
      const wait = (rule.schedule_minutes ?? 0) * 60_000;
      return last === null || at - (last.finished_at ?? 0) >= wait ? base.head_sha : null;
    }
  }
}

/**
 * The deploys waiting for a worker. When the rule says a deploy is due and
 * none is open for the repository, the due deploy is written (once: a second
 * call answers with the same row). A project without a rule has nothing due.
 */
export function deploysDue(db: ProjectDb): Deploy[] {
  const at = now(db);
  return write(db, (c) =>
    immediate(c, (tx): Deploy[] => {
      const rule = effectiveTx(tx, "deploy_rule");
      if (rule === null) return [];
      const repo = ruleRepoTx(tx, rule);
      if (repo === null) return [];
      const open = tx
        .query<Deploy, [string]>(
          `SELECT ${COLUMNS} FROM deploys WHERE repo=?1 AND state IN ('waiting','running')`,
        )
        .get(repo);
      if (open !== null) return open.state === "waiting" ? [open] : [];
      const commit = dueCommitTx(tx, rule, repo, at);
      if (commit === null) return [];
      const id = ulid();
      tx.query(
        `INSERT INTO deploys(id, repo, commit_sha, trigger_kind, state, created_at)
         VALUES (?1,?2,?3,?4,'waiting',?5)`,
      ).run(id, repo, commit, rule.trigger, at);
      return [deployTx(tx, id) as Deploy];
    }),
  );
}

/** What a claim did. */
export interface DeployClaim {
  /** True when the worker now holds the deploy and runs it; false when it was refused or not waiting. */
  applied: boolean;
  /** The row as it is after the call: `running` for the worker, `refused` with its reason, or as it was. */
  deploy: Deploy;
}

/** Why the CI state does not allow deploying `commit` of `repo`, or null when it is green at that commit. */
function ciRefusalTx(c: Database, repo: string, commit: string): string | null {
  const b = baseTx(c, repo);
  if (b === null) return `The CI watcher has not reported repository ${repo} yet: CI is unknown.`;
  if (b.head_sha !== commit)
    return `The CI watcher has not reported commit ${commit}: the base head it saw is ${b.head_sha}. CI is unknown.`;
  if (b.state === "red") return `CI is red at ${commit}. ${ciReason(b)}`;
  return null;
}

/**
 * Worker `by` claims deploy `id`. A waiting deploy whose commit is green in
 * `ci_base` goes to `running`; red or unknown CI (or a rule that is gone)
 * ends it as `refused` with the reason and starts nothing. A deploy that is not
 * waiting (already claimed, or ended) is not given again.
 */
export function claimDeploy(db: ProjectDb, id: string, by: string): DeployClaim {
  const at = now(db);
  return write(db, (c) =>
    immediate(c, (tx): DeployClaim => {
      const d = deployTx(tx, id);
      if (d === null) throw new StoreError({ kind: "not_found" });
      if (d.state !== "waiting") return { applied: false, deploy: d };
      const why =
        effectiveTx(tx, "deploy_rule") === null
          ? "The project has no deploy rule any more."
          : ciRefusalTx(tx, d.repo, d.commit_sha);
      if (why !== null) {
        tx.query(
          `UPDATE deploys SET state='refused', reason=?2, finished_at=?3, claimed_by=?4
            WHERE id=?1`,
        ).run(id, why.slice(0, 4_000), at, by);
        return { applied: false, deploy: deployTx(tx, id) as Deploy };
      }
      tx.query("UPDATE deploys SET state='running', started_at=?2, claimed_by=?3 WHERE id=?1").run(
        id,
        at,
        by,
      );
      return { applied: true, deploy: deployTx(tx, id) as Deploy };
    }),
  );
}
