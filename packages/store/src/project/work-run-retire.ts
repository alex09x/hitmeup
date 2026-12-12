/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How the server takes a claimed Run away from its Runner (hitmeup-store
// project/work_run_retire.rs; work-run-end.ts is what the Runner itself
// says):
// - expiry: a claim not renewed in time. The Ticket goes back to Ready,
//   counted as a failed Run;
// - a revoked device: in the transaction of the revoke itself, every Run
//   that device holds ends and its Ticket goes back to Ready (not counted).
//   A device allowed again later starts with nothing;
// - an agent that may not work on the Ticket any more: at its next renewal.
//
// The line in the Ticket's thread is written when it can be; the journal
// entry always is.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { openFailedBuildsTx } from "./lead-failed-builds.ts";
import { changedTx, logTx, type Post, ticketTx } from "./work.ts";
import { finishRun } from "./work-delegate.ts";
import { settle, settleBuild } from "./work-review.ts";
import { lineTx } from "./work-run-end.ts";
import type { EndLines } from "./work-run-route.ts";
import { RUN, type Run, runTicketState, runTx } from "./work-runs.ts";

/** Why and how a claimed Run is taken away. */
export interface Retire {
  /** The state the Run ends in: `expired` or `retired`. */
  state: string;
  /** The journal's word for it. */
  event: string;
  why: string;
  /** Whether it counts as a failed Run of its Ticket. */
  count: boolean;
  /** Who the journal names. */
  actor: string;
}

/** End the claimed Run `run` as `how` says; its Ticket, if it is still held by this Run, goes back to Ready. */
export function retireRunTx(
  db: ProjectDb,
  tx: Database,
  run: Run,
  how: Retire,
  lines: EndLines | null,
  now: number,
): void {
  tx.query(
    "UPDATE work_runs SET state=?2, why=?3, ended_at=?4 WHERE id=?1 AND state='claimed'",
  ).run(run.id, how.state, how.why, now);
  const t = ticketTx(tx, run.ticket_id);
  if (t === null) throw new StoreError({ kind: "not_found" });
  if (t.state !== runTicketState(run) || t.fence !== run.fence) return;
  let state: string;
  let stuck: boolean;
  let reviewNote: string | null = null;
  if (run.purpose === "review")
    [state, stuck, reviewNote] = settle(tx, db.projectId, t, run, null, how.count, now);
  else {
    [state, stuck] = settleBuild(tx, t, false, how.count, now);
    const ending = { id: run.id, state: how.state, why: how.why, report: null };
    if (stuck) openFailedBuildsTx(tx, t, ending, how.actor, now);
  }
  let line: string | null = null;
  if (lines?.post) {
    const written = reviewNote === null ? null : `${lines.post.msg.body} ${reviewNote}`;
    line = lineTx(
      db,
      tx,
      lines.post,
      written ?? (stuck ? lines.stuck_body : null),
      lines.body_chars,
    );
  }
  logTx(
    tx,
    "ticket",
    t.id,
    t.rev + 1,
    how.event,
    how.actor,
    [runTicketState(run), state],
    `run ${run.id}: ${how.why}`,
    line,
    now,
  );
  changedTx(tx, "ticket", t.id, t.chat_id, state, t.rev + 1, now);
  if (how.count) {
    const ended = runTx(tx, run.id);
    if (ended !== null)
      finishRun(db, tx, t, ended, false, stuck, { actor: how.actor, role: null, now }, null);
  }
}

/** The Runs whose claim was not renewed in time, the oldest first. */
export function workRunsOverdue(db: ProjectDb, now: number): Run[] {
  return read(db, (c) =>
    c
      .query<Run, [number]>(
        `SELECT ${RUN} FROM work_runs WHERE state='claimed' AND lease_until<?1 ORDER BY lease_until`,
      )
      .all(now),
  );
}

/** The Runs device `deviceId` of `agentId` holds now. */
export function workRunsHeld(db: ProjectDb, agentId: string, deviceId: string): Run[] {
  return read(db, (c) =>
    c
      .query<Run, [string, string]>(
        `SELECT ${RUN} FROM work_runs WHERE state='claimed' AND agent_id=?1 AND device_id=?2 ORDER BY created_at`,
      )
      .all(agentId, deviceId),
  );
}

/**
 * Retire Run `id` if its claim is still overdue at `now`: its Ticket goes
 * back to Ready (counted as a failed Run). `lines`: the line in the
 * Ticket's thread, when one can be written. Whether it expired.
 */
export function workExpireRun(
  db: ProjectDb,
  id: string,
  now: number,
  lines: EndLines | null,
): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const run = runTx(tx, id);
      if (run === null || run.state !== "claimed" || run.lease_until >= now) return false;
      const how = {
        state: "expired",
        event: "run_expired",
        why: "the claim was not renewed in time",
        count: true,
        actor: run.agent_id,
      };
      retireRunTx(db, tx, run, how, lines, now);
      return true;
    }),
  );
}

/**
 * Inside the revoke of device `deviceId` of `agentId` by `by`: end every Run
 * it holds. `lines`: a line per Run id, where one could be made.
 */
export function retireDeviceTx(
  db: ProjectDb,
  tx: Database,
  agentId: string,
  deviceId: string,
  by: string,
  lines: readonly (readonly [string, Post])[],
  bodyChars: number,
  now: number,
): void {
  const held = tx
    .query<Run, [string, string]>(
      `SELECT ${RUN} FROM work_runs WHERE state='claimed' AND agent_id=?1 AND device_id=?2`,
    )
    .all(agentId, deviceId);
  for (const run of held) {
    const how = {
      state: "retired",
      event: "run_retired",
      why: "its device may not run any more",
      count: false,
      actor: by,
    };
    const post = lines.find(([id]) => id === run.id)?.[1] ?? null;
    const end = post === null ? null : { post, stuck_body: "", body_chars: bodyChars };
    retireRunTx(db, tx, run, how, end, now);
  }
}
