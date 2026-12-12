/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The coordinator of the asking project takes a job (the question of the
// peer's planner in an open ask thread) and ends it with a reply, which goes
// into the thread as a message of this project, or with a failure.

import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { projectPauseTx } from "./pause.ts";
import { type By, type Request, requestTx, type Ticket, ticketTx } from "./work.ts";
import { type Ask, getAsk } from "./work-ask.ts";
import { type AskJob, cancelJobsTx, JOB_COLS, JOB_LEASE_MS, jobTx } from "./work-ask-job-state.ts";
import { type AskMessage, postTicketSideTx, threadTx } from "./work-ask-thread.ts";

/** What the coordinator is told of a job. */
export interface ClaimedAskJob {
  job: AskJob;
  /** The peer's question: the message that started the job. */
  question: AskMessage;
  ask: Ask;
  ticket: Ticket;
  request: Request;
  /** The whole thread, in order. */
  thread: AskMessage[];
}

const gone = () => new StoreError({ kind: "run_gone" });

function snapshot(tx: Parameters<typeof jobTx>[0], job: AskJob): Omit<ClaimedAskJob, "job"> | null {
  const ask = getAsk(tx, job.link_id, job.ask_id);
  if (ask === null || ask.outcome !== null) return null;
  const ticket = ask.ticket_id === null ? null : ticketTx(tx, ask.ticket_id);
  const request = ticket === null ? null : requestTx(tx, ticket.request_id);
  if (ticket === null || request === null) return null;
  const thread = threadTx(tx, job.link_id, job.ask_id);
  const question = thread.find((m) => m.id === job.message_id);
  return question === undefined ? null : { question, ask, ticket, request, thread };
}

/** Whether job `j` can still be handed out: its ask goes on, with its Ticket, Request and question. */
export const askJobLiveTx = (tx: Parameters<typeof jobTx>[0], j: AskJob): boolean =>
  snapshot(tx, j) !== null;

/**
 * Agent `agent` takes the oldest job that waits (or whose claim ran out). A
 * job whose ask ended is cancelled on the way. Null when none is there.
 */
export function workAskJobClaim(db: ProjectDb, agent: string, now: number): ClaimedAskJob | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      if (projectPauseTx(tx) !== null) return null;
      const jobs = tx
        .query<AskJob, [number]>(
          `SELECT ${JOB_COLS} FROM work_ask_jobs
            WHERE status='ready' OR (status='running' AND lease_until<=?1)
            ORDER BY created_at, message_id`,
        )
        .all(now);
      for (const j of jobs) {
        const s = snapshot(tx, j);
        if (s === null) {
          tx.query(
            `UPDATE work_ask_jobs SET status='cancelled',note='the ask ended',updated_at=?4
              WHERE link_id=?1 AND ask_id=?2 AND message_id=?3`,
          ).run(j.link_id, j.ask_id, j.message_id, now);
          continue;
        }
        tx.query(
          `UPDATE work_ask_jobs SET status='running',fence=fence+1,agent_id=?4,lease_until=?5,
                  updated_at=?6 WHERE link_id=?1 AND ask_id=?2 AND message_id=?3`,
        ).run(j.link_id, j.ask_id, j.message_id, agent, now + JOB_LEASE_MS, now);
        const job = jobTx(tx, j.link_id, j.ask_id, j.message_id);
        if (job === null) continue;
        return { job, ...s };
      }
      return null;
    }),
  );
}

/**
 * The coordinator `agent` holds job `message` of ask `ask` over `link` (taken
 * at `fence`) for another lease. Returns the new end of the lease; `run_gone`
 * when the claim is not this one's any more or the ask ended.
 */
export function workAskJobRenew(
  db: ProjectDb,
  link: string,
  ask: string,
  message: string,
  fence: number,
  agent: string,
  now: number,
): number {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const j = jobTx(tx, link, ask, message);
      if (j === null || j.fence !== fence || j.agent_id !== agent || j.status !== "running")
        throw gone();
      const own = getAsk(tx, link, ask);
      if (own === null || own.outcome !== null) {
        cancelJobsTx(tx, link, ask, "the ask ended", now);
        throw gone();
      }
      const until = now + JOB_LEASE_MS;
      tx.query(
        `UPDATE work_ask_jobs SET lease_until=?4,updated_at=?5
          WHERE link_id=?1 AND ask_id=?2 AND message_id=?3`,
      ).run(link, ask, message, until, now);
      return until;
    }),
  );
}

/** How a coordinator ends a job. */
export type AskJobEnd =
  | {
      kind: "reply";
      id: string;
      text: string;
      author: string;
      project: string;
      rulesMissing?: string | null;
    }
  | { kind: "failed"; why: string; rulesMissing?: string | null };

/**
 * The coordinator `agent` ends job `message` of ask `ask` over `link` that it
 * took at `fence`. A reply is posted into the thread as a message of this
 * project (once: the same end again changes nothing). `run_gone` when the job
 * is not this claim's any more (a person answered, the ask ended, a newer claim).
 */
export function workAskJobEnd(
  db: ProjectDb,
  link: string,
  ask: string,
  message: string,
  fence: number,
  agent: string,
  end: AskJobEnd,
  by: By,
): AskJob {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const j = jobTx(tx, link, ask, message);
      if (j === null || j.fence !== fence || j.agent_id !== agent) throw gone();
      const done = j.status === "done" || j.status === "failed";
      if (done) return j;
      if (j.status !== "running") throw gone();
      const own = getAsk(tx, link, ask);
      if (own === null || own.outcome !== null) {
        cancelJobsTx(tx, link, ask, "the ask ended", by.now);
        throw gone();
      }
      if (end.kind === "failed") {
        tx.query(
          `UPDATE work_ask_jobs SET status='failed',note=?4,rules_missing=?6,updated_at=?5
            WHERE link_id=?1 AND ask_id=?2 AND message_id=?3`,
        ).run(link, ask, message, end.why, by.now, end.rulesMissing ?? null);
      } else {
        const made = postTicketSideTx(
          tx,
          db.projectId,
          link,
          ask,
          { id: end.id, author: end.author, author_project: end.project, text: end.text },
          by,
        );
        tx.query(
          `UPDATE work_ask_jobs SET status='done',note=?4,rules_missing=?6,updated_at=?5
            WHERE link_id=?1 AND ask_id=?2 AND message_id=?3`,
        ).run(link, ask, message, made.id, by.now, end.rulesMissing ?? null);
      }
      return jobTx(tx, link, ask, message) as AskJob;
    }),
  );
}

/** The job for question `message` of ask `ask` over `link`. */
export const workAskJob = (db: ProjectDb, link: string, ask: string, message: string) =>
  read(db, (c) => jobTx(c, link, ask, message));

/** The jobs of ask `ask` over `link`, oldest first. */
export const workAskJobs = (db: ProjectDb, link: string, ask: string) =>
  read(db, (c) =>
    c
      .query<AskJob, [string, string]>(
        `SELECT ${JOB_COLS} FROM work_ask_jobs WHERE link_id=?1 AND ask_id=?2
          ORDER BY created_at, message_id`,
      )
      .all(link, ask),
  );
