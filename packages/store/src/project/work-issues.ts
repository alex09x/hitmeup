/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Requests that come from GitHub issues (no Rust counterpart). One issue is
// at most one Request, whoever asks and however often (a unique index on the
// repository and the issue number backs the check made here). The author
// decides the start: a trusted author's Request is an ordinary Inbox Request
// (approval `none`, and `auto` when the project lets such Requests run
// without a person); anyone else's waits (`pending`) until a person who owns
// or administers the project approves it (an ordinary Inbox Request then) or
// rejects it (cancelled). A Request that waits cannot be moved any other way.

import type { Database } from "bun:sqlite";
import { parseGitHubRepo } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { groupingOnTx, joinBatchTx } from "./intake-batches.ts";
import { writeTx } from "./messages.ts";
import { atRev, type By, changedTx, logTx, type Post, type Request, requestTx } from "./work.ts";
import { askStateTx } from "./work-ask-answer.ts";
import { autoShapeTx } from "./work-auto.ts";
import { repoLinkTx } from "./work-repo-link.ts";
import { type NewRequest, taken } from "./work-requests.ts";
import { rule, senderTx } from "./work-sender.ts";
import { adminTx } from "./work-setup.ts";

/** A Request to make from an issue of the repository bound as `binding`. */
export interface NewIssueRequest extends NewRequest {
  /** The name of the repository binding whose link the issue belongs to. */
  binding: string;
  /** The issue's number in its repository. */
  number: number;
  /** The issue's page on GitHub. */
  url: string;
  /** The login of the issue's author, as GitHub spells it. */
  author: string;
}

/** The Request of an issue, and whether this call made it (false: it was there). */
export interface IssueRequest {
  request: Request;
  created: boolean;
}

const notFound = () => new StoreError({ kind: "not_found" });

/** The Request made from issue `number` of repository `repo` (`owner/name`), if any. */
function ofIssue(c: Database, repo: string, number: number): Request | null {
  const row = c
    .query<{ id: string }, [string, number]>(
      "SELECT id FROM work_requests WHERE issue_repo=?1 AND issue_number=?2",
    )
    .get(repo, number);
  return row === null ? null : requestTx(c, row.id);
}

/**
 * The group of the worker team that works with repository `repo` (the oldest
 * team by id when several do), or null when no team has it or its group is
 * archived.
 */
export function workerTeamGroup(db: ProjectDb, repo: string): { id: string; name: string } | null {
  return read(db, (c) =>
    c
      .query<{ id: string; name: string }, [string]>(
        `SELECT g.id AS id, g.name AS name FROM worker_teams t JOIN groups g ON g.id=t.group_id
          WHERE t.repo=?1 AND g.archived_at IS NULL ORDER BY t.id LIMIT 1`,
      )
      .get(repo),
  );
}

/**
 * Move a Request of an issue that is handed in again to the group `team` of
 * its repository: only when it is in Shaping (or waits for approval, which
 * keeps it in Inbox), has no Tickets, and no team of
 * the repository works in its current group. The first line of its thread
 * (and the lines of the thread in that group) follow it. Otherwise `r` as it is.
 */
function moveToTeamTx(
  tx: Database,
  r: Request,
  repo: string,
  team: string | null,
  by: By,
): Request {
  // A Request that waits for approval is always in Inbox: it counts as the early state too.
  const early = r.state === "shaping" || (r.state === "inbox" && r.approval === "pending");
  if (team === null || r.chat_id === team || !early) return r;
  const has = tx
    .query<{ n: number }, [string]>("SELECT count(*) AS n FROM work_tickets WHERE request_id=?1")
    .get(r.id);
  if ((has?.n ?? 0) > 0) return r;
  const here = tx
    .query<{ n: number }, [string, string]>(
      "SELECT count(*) AS n FROM worker_teams WHERE repo=?1 AND group_id=?2",
    )
    .get(repo, r.chat_id);
  if ((here?.n ?? 0) > 0) return r;
  tx.query("UPDATE work_requests SET chat_id=?2, rev=rev+1, updated_at=?3 WHERE id=?1").run(
    r.id,
    team,
    by.now,
  );
  tx.query("UPDATE messages SET chat_id=?2 WHERE thread_id=?1 AND chat_id=?3").run(
    r.thread_id,
    team,
    r.chat_id,
  );
  logTx(
    tx,
    "request",
    r.id,
    r.rev + 1,
    "moved",
    by.actor,
    [r.state, r.state],
    "group",
    null,
    by.now,
  );
  changedTx(tx, "request", r.id, team, r.state, r.rev + 1, by.now);
  return requestTx(tx, r.id) ?? r;
}

/**
 * Make the Request of an issue (in Inbox) with its first line `post`, or find
 * the one it already has: asking again for the same issue returns the first
 * Request and writes nothing. A new Request is `pending` for an author the
 * binding does not trust and `none` for one it does; it is `auto` when the
 * author is trusted and the binding's setting says such Requests run on their
 * own. `work_rule` when the binding has no GitHub link or issue intake is off
 * (an issue already taken is found whatever the setting is now).
 */
export function workRequestFromIssue(
  db: ProjectDb,
  r: NewIssueRequest,
  by: By,
  post: Post,
  teamGroupId: string | null = null,
  batchId: string | null = null,
): IssueRequest {
  if (!Number.isSafeInteger(r.number) || r.number < 1) {
    throw rule("An issue number is a whole number from 1.");
  }
  if (r.author === "" || r.url === "") throw rule("An issue has an author and a link.");
  return write(db, (c) =>
    immediate(c, (tx): IssueRequest => {
      const link = repoLinkTx(tx, r.binding);
      if (link === null) throw notFound();
      const repo = link.github === null ? undefined : parseGitHubRepo(link.github);
      if (repo === undefined) throw rule("This repository is not linked to GitHub.");
      const slug = `${repo.owner}/${repo.name}`;
      const known = ofIssue(tx, slug, r.number);
      if (known !== null) {
        return { request: moveToTeamTx(tx, known, r.binding, teamGroupId, by), created: false };
      }
      if (!link.issues_intake) throw rule("Issue intake is off for this repository.");
      const trusted = link.trusted_authors.includes(r.author.toLowerCase());
      const approval = trusted ? "none" : "pending";
      // In a batch with grouping on, the Request waits unsorted for the grouper: it never runs on its own.
      const grouped = batchId !== null && groupingOnTx(tx);
      const auto = trusted && link.issues_auto && !grouped ? 1 : 0;
      senderTx(tx, db.projectId, r.chat_id, by, null);
      const seq = writeTx(db, tx, post.msg, [], post.recipients, post.limits);
      try {
        tx.query(
          `INSERT INTO work_requests(id, code, title, text, state, chat_id, thread_id,
                   created_by, created_at, updated_at, created_seq,
                   issue_repo, issue_number, issue_url, issue_author, approval, auto)
                 VALUES (?1,?2,?3,?4,'inbox',?5,?6,?7,?8,?8,?9,?10,?11,?12,?13,?14,?15)`,
        ).run(
          r.id,
          r.code,
          r.title,
          r.text,
          r.chat_id,
          post.msg.id,
          by.actor,
          by.now,
          seq,
          slug,
          r.number,
          r.url,
          r.author,
          approval,
          auto,
        );
      } catch (e) {
        throw taken(StoreError.from(e));
      }
      logTx(
        tx,
        "request",
        r.id,
        1,
        "created",
        by.actor,
        [null, "inbox"],
        `issue ${slug}#${r.number}`,
        post.msg.id,
        by.now,
      );
      changedTx(tx, "request", r.id, r.chat_id, "inbox", 1, by.now);
      if (batchId !== null) {
        joinBatchTx(tx, batchId, r.binding, grouped, r.id, r.number, by.actor, by.now);
      }
      // A trusted author's Request with the setting on is taken into Shaping at once.
      if (auto === 1) autoShapeTx(tx, r.id, by, post.msg.id);
      const out = requestTx(tx, r.id);
      if (out === null) throw notFound();
      return { request: out, created: true };
    }),
  );
}

/**
 * Settle Request `id` (at `ifRev`) that waits for approval: `approve` makes it
 * an ordinary Inbox Request, otherwise it is cancelled (rejected). Only a
 * person who owns or administers the project may; `work_rule` for a Request
 * that does not wait.
 */
function settle(
  db: ProjectDb,
  id: string,
  ifRev: number,
  approve: boolean,
  by: By,
  post: Post,
): Request {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by.actor);
      const r = requestTx(tx, id);
      if (r === null) throw notFound();
      atRev(r.rev, ifRev);
      if (r.approval !== "pending") throw rule("This Request is not waiting for approval.");
      writeTx(db, tx, post.msg, [], post.recipients, post.limits);
      const approval = approve ? "approved" : "rejected";
      const state = approve ? r.state : "cancelled";
      tx.query(
        "UPDATE work_requests SET approval=?2, state=?3, rev=rev+1, updated_at=?4 WHERE id=?1",
      ).run(r.id, approval, state, by.now);
      logTx(
        tx,
        "request",
        r.id,
        r.rev + 1,
        approval,
        by.actor,
        [r.state, state],
        null,
        post.msg.id,
        by.now,
      );
      changedTx(tx, "request", r.id, r.chat_id, state, r.rev + 1, by.now);
      if (state !== r.state) askStateTx(tx, r.id, state, by.now);
      const out = requestTx(tx, r.id);
      if (out === null) throw notFound();
      return out;
    }),
  );
}

/** Approve the pending Request `id` (at `ifRev`): it becomes an ordinary Inbox Request. */
export function workApproveRequest(
  db: ProjectDb,
  id: string,
  ifRev: number,
  by: By,
  post: Post,
): Request {
  return settle(db, id, ifRev, true, by, post);
}

/** Reject the pending Request `id` (at `ifRev`): it is cancelled. */
export function workRejectRequest(
  db: ProjectDb,
  id: string,
  ifRev: number,
  by: By,
  post: Post,
): Request {
  return settle(db, id, ifRev, false, by, post);
}
