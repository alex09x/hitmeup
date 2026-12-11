/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The CI state of a repository's base branch (no Rust counterpart), kept from
// what the worker's CI watcher reports of the branch head. One row per
// repository. A red head starts a red period: the first red commit, the last
// green commit before it, the failed run and the log of its failed jobs are
// kept, and one urgent Request "fix main" is opened in the same transaction.
// A repeated red report changes nothing of that: the period has its Request
// already (even when a person has since closed it). A green head ends the
// period: the state is cleared, and the Request is cancelled when nobody has
// taken it into work (it is still in Inbox, with no Tickets); a Request that
// was taken stays open, for whoever works on it.

import type { Database } from "bun:sqlite";
import { CI_LOG_MAX, type CiSource } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { type By, type Post, type Request, requestTx } from "./work.ts";
import { type MoveLines, moveRequestTx, type NewRequest, newRequestTx } from "./work-requests.ts";

/** What the watcher saw at the head of the base branch of repository `repo`. */
export interface CiReport {
  repo: string;
  branch: string;
  state: "green" | "red";
  head_sha: string;
  run_url: string | null;
  excerpt: string | null;
  first_red_sha: string | null;
  last_green_sha: string | null;
  /** Who ran the check (the watcher's GitHub CI when left out). */
  source?: CiSource | undefined;
  /** The log of the run, kept as far as `CI_LOG_MAX` allows (none when left out). */
  log?: string | null | undefined;
}

/** The kept state of one repository's base branch. */
export interface CiBase {
  repo: string;
  branch: string;
  state: "green" | "red";
  head_sha: string;
  first_red_sha: string | null;
  last_green_sha: string | null;
  run_url: string | null;
  excerpt: string | null;
  /** Who wrote the state: the GitHub CI watcher or the stand's main check. */
  source: CiSource;
  /** The log of the last run, bounded to `CI_LOG_MAX` characters; null when none was reported. */
  log: string | null;
  /** The Request of the red period (kept after it, until the next one). */
  request_id: string | null;
  changed_at: number;
  updated_at: number;
}

/** What a report made of the Request: the one it opened, or the one it cancelled. */
export interface CiOutcome {
  base: CiBase;
  /** True when this report started a red period (a green head turning red, or the first red seen). */
  started: boolean;
  /** True when this report ended a red period. */
  ended: boolean;
  opened: Request | null;
  closed: Request | null;
}

/** The lines a report may write: a new Request, or the cancel of one. Used only when the report needs them. */
export interface CiPlan {
  open: { request: NewRequest; post: Post } | null;
  close: MoveLines | null;
}

const COLUMNS = `repo, branch, state, head_sha, first_red_sha, last_green_sha, run_url, excerpt,
  source, log, request_id, changed_at, updated_at`;

/** The log of a report as the state keeps it: none when empty, cut to `CI_LOG_MAX` characters. */
const keptLog = (log: string | null | undefined): string | null =>
  log === null || log === undefined || log === "" ? null : log.slice(0, CI_LOG_MAX);

/** The kept state of repository `repo`, read on connection `c`, or null before the first report. */
export const baseTx = (c: Database, repo: string): CiBase | null =>
  c.query<CiBase, [string]>(`SELECT ${COLUMNS} FROM ci_base WHERE repo=?1`).get(repo);

/** The base branch state kept for repository `repo`, or null before the first report. */
export const ciBase = (db: ProjectDb, repo: string): CiBase | null =>
  read(db, (c) => baseTx(c, repo));

/** The base branch state of every repository that has reported, by name. */
export const ciBases = (db: ProjectDb): CiBase[] =>
  read(db, (c) => c.query<CiBase, []>(`SELECT ${COLUMNS} FROM ci_base ORDER BY repo`).all());

/**
 * The state after `rep` on top of `prev` (what was kept, if anything). A
 * report for another branch starts again, as the first one. Red keeps the
 * commits of the period it continues; green keeps the head as the last green.
 */
export function ciNext(prev: CiBase | null, rep: CiReport, now: number): CiBase {
  const same = prev !== null && prev.branch === rep.branch;
  const before = same ? prev : null;
  const requestId = before?.request_id ?? null;
  const source = rep.source ?? "github";
  const log = keptLog(rep.log);
  if (rep.state === "green") {
    return {
      repo: rep.repo,
      branch: rep.branch,
      state: "green",
      head_sha: rep.head_sha,
      first_red_sha: null,
      last_green_sha: rep.head_sha,
      run_url: null,
      excerpt: null,
      source,
      log,
      request_id: requestId,
      changed_at: before?.state === "green" ? before.changed_at : now,
      updated_at: now,
    };
  }
  const continues = before?.state === "red";
  return {
    repo: rep.repo,
    branch: rep.branch,
    state: "red",
    head_sha: rep.head_sha,
    first_red_sha: continues
      ? (before.first_red_sha ?? rep.head_sha)
      : (rep.first_red_sha ?? rep.head_sha),
    last_green_sha: before?.last_green_sha ?? rep.last_green_sha,
    run_url: rep.run_url,
    excerpt: rep.excerpt,
    source,
    log,
    request_id: requestId,
    changed_at: continues ? before.changed_at : now,
    updated_at: now,
  };
}

/**
 * The red base state that stops the Queue from taking a Ticket of Request `request` onto base
 * `branch` of repository `repo`, or null. The Tickets of the "fix main" Request of the red
 * period are let through: they are what turns the state green.
 */
export function ciHolds(c: Database, repo: string, branch: string, request: string): CiBase | null {
  const b = ciRed(c, repo, branch);
  return b === null || b.request_id === request ? null : b;
}

/** The red state of base `branch` of repository `repo`, or null when it is green or unknown. */
export function ciRed(c: Database, repo: string, branch: string): CiBase | null {
  const b = baseTx(c, repo);
  return b === null || b.state !== "red" || b.branch !== branch ? null : b;
}

/** Why the Queue waits while base `b` is red: the red commit and the failed run. */
export function ciReason(b: CiBase): string {
  const run = b.run_url === null ? "" : ` Failed run: ${b.run_url}.`;
  return `Base branch ${b.branch} is red since ${b.first_red_sha ?? b.head_sha}.${run} The Queue lands again when it is green.`;
}

/** Whether Request `id` is one nobody took into work: in Inbox, with no Ticket, and no cancel under way. */
function untaken(c: Database, id: string): Request | null {
  const r = requestTx(c, id);
  if (r === null || r.state !== "inbox" || r.cancel_pending || r.approval === "pending")
    return null;
  const t = c
    .query<{ n: number }, [string]>("SELECT count(*) AS n FROM work_tickets WHERE request_id=?1")
    .get(r.id);
  return (t?.n ?? 0) === 0 ? r : null;
}

/**
 * Record `rep` for its repository and do what it needs of the Request, all in
 * one transaction. `plan` holds the lines of a Request to open and of the
 * cancel of one; they are used only when this report needs them.
 */
export function ciBaseReport(db: ProjectDb, rep: CiReport, by: By, plan: CiPlan): CiOutcome {
  return write(db, (c) =>
    immediate(c, (tx): CiOutcome => {
      const prev = baseTx(tx, rep.repo);
      const base = ciNext(prev, rep, by.now);
      const wasRed = prev?.state === "red" && prev.branch === rep.branch;
      const started = base.state === "red" && !wasRed;
      const ended = base.state === "green" && wasRed;
      let opened: Request | null = null;
      let closed: Request | null = null;
      if (started && plan.open !== null) {
        const note = `base branch ${rep.branch} is red`;
        opened = newRequestTx(db, tx, plan.open.request, by, plan.open.post, note);
        base.request_id = opened.id;
      }
      if (ended && base.request_id !== null && plan.close !== null) {
        const r = untaken(tx, base.request_id);
        if (r !== null) {
          const note = `base branch ${rep.branch} is green again`;
          closed = moveRequestTx(db, tx, r.id, r.rev, "cancelled", note, by, plan.close);
        }
      }
      tx.query(
        `INSERT INTO ci_base(${COLUMNS}) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)
         ON CONFLICT(repo) DO UPDATE SET branch=excluded.branch, state=excluded.state,
           head_sha=excluded.head_sha, first_red_sha=excluded.first_red_sha,
           last_green_sha=excluded.last_green_sha, run_url=excluded.run_url,
           excerpt=excluded.excerpt, source=excluded.source, log=excluded.log,
           request_id=excluded.request_id,
           changed_at=excluded.changed_at, updated_at=excluded.updated_at`,
      ).run(
        base.repo,
        base.branch,
        base.state,
        base.head_sha,
        base.first_red_sha,
        base.last_green_sha,
        base.run_url,
        base.excerpt,
        base.source,
        base.log,
        base.request_id,
        base.changed_at,
        base.updated_at,
      );
      return { base, started, ended, opened, closed };
    }),
  );
}
