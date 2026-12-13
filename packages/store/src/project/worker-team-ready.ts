/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The work of a worker role that the READY queries of worker-team.ts do not
// list: every other item a claim route of the role can take. The coordinator
// takes lead Runs (lead-runs/claim), lead rounds of a plan review
// (plan-leads/claim), ask jobs (ask-jobs/claim) and the Request of a Shape Run
// whose lease ran out (shape-runs/claim expires it first); builder and
// reviewer take a Run whose claim ran out (runs/claim expires it first); the
// reviewer takes plan and question reviews (plan-reviews/claim); the Queue
// settles landing intents and admits accepted Tickets (queue/claim), makes the
// branch of a group, starts an approved group and brings a made branch that
// was behind the base up to date with it (queue/branches). Each item
// is checked as its claim checks it, so a hint never wakes a role for work its
// group or history keeps from it.

import type { Database } from "bun:sqlite";
import { isKind } from "../error.ts";
import { admissibleTx } from "./queue-intake.ts";
import { behindBranchIn, groupRepoTx, pendingBranchIn } from "./request-groups-branch.ts";
import { requestTx } from "./work.ts";
import { askJobLiveTx } from "./work-ask-job.ts";
import { type AskJob, JOB_COLS } from "./work-ask-job-state.ts";
import { splitHeldTx } from "./work-dispatch.ts";
import { takable } from "./work-plan-lead-run.ts";
import { awaitingReviewIds } from "./work-plan-review-awaiting.ts";
import { senderTx } from "./work-sender.ts";
import { MAX_FAILURES } from "./work-shape.ts";
import type { WorkerGrant } from "./worker-team-types.ts";

/** Who asks: grant agent `agent` in group `group` of project `projectId`, at `now`. */
export interface Asker {
  projectId: string;
  group: string;
  agent: string;
  now: number;
}

/** A work item and the seq of the board item its authorization is checked against. */
export interface Item {
  id: string;
  created: number;
}

/** The first of `rows` the asker may act on with `role`, as the claims check it (senderTx). */
export function firstAllowedTx(
  c: Database,
  a: Asker,
  role: string | null,
  rows: readonly Item[],
): string | null {
  for (const { id, created } of rows) {
    try {
      senderTx(c, a.projectId, a.group, { actor: a.agent, role, now: a.now }, created);
      return id;
    } catch (e) {
      if (!isKind(e, "forbidden") && !isKind(e, "work_rule")) throw e;
    }
  }
  return null;
}

/** An open lead Run (or one whose claim ran out) of a Ticket of the group that still waits for the lead. */
function leadRunTx(c: Database, a: Asker): string | null {
  const rows = c
    .query<Item, [string, number]>(
      `SELECT l.id AS id, r.created_seq AS created FROM work_lead_runs l
         JOIN work_tickets t ON t.id=l.ticket_id JOIN work_requests r ON r.id=t.request_id
         WHERE r.chat_id=?1 AND t.waits='lead' AND t.state NOT IN ('cancelled','superseded')
           AND (t.state<>'done' OR l.review_cap=1)
          AND (l.state='open' OR (l.state='claimed' AND l.lease_until<=?2))
        ORDER BY l.created_at, l.id`,
    )
    .all(a.group, a.now);
  return firstAllowedTx(c, a, "coordinator", rows);
}

/** An open lead round of a plan review (or one whose lease ran out) whose draft a lead may take now. */
function planLeadTx(c: Database, a: Asker): string | null {
  const rows = c
    .query<{ id: string; request_id: string }, [string, number]>(
      `SELECT p.id AS id, p.request_id AS request_id FROM work_plan_reviews p
         JOIN work_requests r ON r.id=p.request_id
        WHERE p.input='lead' AND r.chat_id=?1
          AND (p.state='open' OR (p.state='running' AND p.lease_until<=?2))
        ORDER BY p.created_at, p.id`,
    )
    .all(a.group, a.now)
    .flatMap(({ id, request_id }) => {
      const r = requestTx(c, request_id);
      return r !== null && takable(c, r) ? [{ id, created: r.created_seq }] : [];
    });
  return firstAllowedTx(c, a, "coordinator", rows);
}

/**
 * An ask job the coordinator can take: ready, or running with its lease
 * ended, and its ask not ended. Like workAskJobClaim it has no group check.
 */
function askJobTx(c: Database, now: number): string | null {
  const jobs = c
    .query<AskJob, [number]>(
      `SELECT ${JOB_COLS} FROM work_ask_jobs
        WHERE status='ready' OR (status='running' AND lease_until<=?1)
        ORDER BY created_at, message_id`,
    )
    .all(now);
  return jobs.find((j) => askJobLiveTx(c, j))?.message_id ?? null;
}

/** A Run of the role (build or review) whose claim ran out: the claim retires it and its Ticket is taken again. */
function overdueRunTx(c: Database, a: Asker, role: "builder" | "reviewer"): string | null {
  const rows = c
    .query<Item & { request_id: string }, [string, number, string]>(
      `SELECT w.id AS id, min(t.created_seq, r.created_seq) AS created, r.id AS request_id
         FROM work_runs w JOIN work_tickets t ON t.id=w.ticket_id JOIN work_requests r ON r.id=t.request_id
        WHERE r.chat_id=?1 AND w.state='claimed' AND w.lease_until<?2
          AND (w.purpose='review')=(?3='reviewer')
        ORDER BY w.lease_until, w.id`,
    )
    .all(a.group, a.now, role);
  return firstAllowedTx(c, a, role, splitHeldTx(c, rows).workable);
}

/** A Request of the group whose draft or question round waits for a plan review. */
function planReviewTx(c: Database, a: Asker): string | null {
  const rows = awaitingReviewIds(c, a.now, null).flatMap((id) => {
    const r = requestTx(c, id);
    return r !== null && r.chat_id === a.group ? [{ id: r.id, created: r.created_seq }] : [];
  });
  return firstAllowedTx(c, a, "reviewer", rows);
}

/** The code of the first approved group of `repo` with a Request in `chat`: the Queue starts it and makes its branch. */
export function approvedGroupIn(c: Database, repo: string, chat: string): string | null {
  const has = c.query(
    `SELECT 1 FROM request_group_items i JOIN work_requests r ON r.id=i.request_id
      WHERE i.group_id=?1 AND r.chat_id=?2`,
  );
  return (
    c
      .query<{ id: string; code: string }, []>(
        "SELECT id, code FROM request_groups WHERE state='approved' ORDER BY seq",
      )
      .all()
      .find(
        (g) =>
          groupRepoTx(c, g.id)?.toLowerCase() === repo.toLowerCase() &&
          has.get(g.id, chat) !== null,
      )?.code ?? null
  );
}

/**
 * A Shape Run of the group whose lease ran out and whose Request the claim
 * offers again once it expired it (shape-runs/claim expires it first): the
 * Request is still shaping at the Run's revision and has failures left.
 */
function overdueShapeTx(c: Database, a: Asker): string | null {
  const rows = c
    .query<Item, [string, number, number]>(
      `SELECT r.id AS id, r.created_seq AS created FROM work_shape_runs s
         JOIN work_requests r ON r.id=s.request_id JOIN work_shapes w ON w.request_id=r.id
        WHERE r.chat_id=?1 AND s.state='running' AND s.lease_until<=?2 AND r.rev=s.request_rev
          AND r.state='shaping' AND r.cancel_pending=0 AND r.origin IS NULL AND r.approval<>'pending'
          AND w.failed+1<?3
        ORDER BY s.lease_until, s.id`,
    )
    .all(a.group, a.now, MAX_FAILURES);
  return firstAllowedTx(c, a, "coordinator", rows);
}

/**
 * A queue entry of the group and `repo` with a landing intent: queue/claim
 * settles it with no group check (the group may have lost its access since).
 */
function landingIntentTx(c: Database, a: Asker, repo: string): string | null {
  return (
    c
      .query<{ id: string }, [string, string]>(
        `SELECT CAST(q.id AS TEXT) AS id FROM work_queue q JOIN work_tickets t ON t.id=q.ticket_id
           JOIN work_requests r ON r.id=t.request_id
          WHERE r.chat_id=?1 AND q.repo=?2 AND q.phase IN ('landing','unknown') ORDER BY q.id`,
      )
      .get(a.group, repo)?.id ?? null
  );
}

/**
 * An accepted Ticket of the group whose candidate is of `repo` and that the
 * Queue may admit: queue/claim admits it first and takes it in the same call,
 * with the group check of an entry without a landing intent. The claim first
 * replaces its device's policy, so a Ticket that only the last reported
 * policies rule out counts too.
 */
function admissionTx(c: Database, a: Asker, repo: string): string | null {
  const rows = admissibleTx(c, a.projectId, a.now).flatMap(({ ticket: t, build }) => {
    if (t.chat_id !== a.group || build.repo.toLowerCase() !== repo.toLowerCase()) return [];
    const r = requestTx(c, t.request_id);
    if (r === null || r.state !== "building" || r.cancel_pending) return [];
    return [{ id: t.id, created: Math.min(t.request_seq, t.created_seq) }];
  });
  return firstAllowedTx(c, a, null, rows);
}

/** The work of role `role` that the READY query of worker-team.ts does not list; null when none. */
export function readyMoreTx(
  c: Database,
  a: Asker,
  repo: string,
  role: Exclude<WorkerGrant["role"], "chat-host">,
): string | null {
  switch (role) {
    case "coordinator":
      return leadRunTx(c, a) ?? planLeadTx(c, a) ?? askJobTx(c, a.now) ?? overdueShapeTx(c, a);
    case "builder":
      return overdueRunTx(c, a, role);
    case "reviewer":
      return overdueRunTx(c, a, role) ?? planReviewTx(c, a);
    case "queue":
      return (
        landingIntentTx(c, a, repo) ??
        admissionTx(c, a, repo) ??
        pendingBranchIn(c, repo, a.group) ??
        approvedGroupIn(c, repo, a.group) ??
        behindBranchIn(c, repo, a.group, a.now)
      );
  }
}
