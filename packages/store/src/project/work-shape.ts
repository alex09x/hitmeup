/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Shaping a Request into a spec and a Ticket plan (hitmeup-store
// project/work_shape.rs): the shape record, the Requests waiting for a
// Coordinator, and who may coordinate. The Runs that shape are
// work-shape-attempts.ts, their ends work-shape-outcome.ts, an accepted
// plan work-shape-plan.ts.

import type { Database } from "bun:sqlite";
import { ulid } from "@hitmeup/proto";
import { read } from "../conn.ts";
import { isKind, StoreError } from "../error.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { heldByGroupTx } from "./request-groups-order.ts";
import { type By, changedTx, logTx, type Post, type Request, requestTx } from "./work.ts";
import { originOf } from "./work-ask.ts";
import { askStateTx } from "./work-ask-answer.ts";
import { undecidedTx } from "./work-ask-rounds.ts";
import { senderTx } from "./work-sender.ts";
import { runnerTx } from "./work-setup.ts";
import { authorizedPlace } from "./work-shape-attempts.ts";

export { returnShapeTx } from "./work-shape-outcome.ts";
export { acceptPlan, releaseDependents, retireShape } from "./work-shape-plan.ts";

export const MAX_FAILURES = 3;
export const MAX_RETURNS = 3;
export const ROLE = "coordinator";

export interface Shape {
  status: string;
  round: number;
  questions: string | null;
  answers: string | null;
  plan: string | null;
  feedback: string | null;
  why: string | null;
  failed: number;
  returns: number;
  /** The asking project's words that answered the planner's questions in the ask thread. */
  reply: string | null;
}

export function getShape(c: Database, id: string): Shape | null {
  return c
    .query<Shape, [string]>(
      `SELECT status,round,questions,answers,plan,feedback,why,failed,returns,reply
         FROM work_shapes WHERE request_id=?1`,
    )
    .get(id);
}

export function workShape(db: ProjectDb, id: string): Shape | null {
  return read(db, (c) => getShape(c, id));
}

/**
 * The Requests a Coordinator may shape now, the oldest change first. A
 * Request of an external author that waits for approval is not among them.
 */
export function workShapePending(db: ProjectDb): Request[] {
  return read(db, (c) =>
    c
      .query<{ id: string }, []>(
        `SELECT r.id AS id FROM work_requests r LEFT JOIN work_shapes s ON s.request_id=r.id
                WHERE r.cancel_pending=0 AND r.approval<>'pending' AND (r.origin IS NULL OR EXISTS(
                  SELECT 1 FROM work_delegations d WHERE d.request_id=r.id AND d.direction='in' AND d.state='admitted'))
                AND ((s.request_id IS NULL AND
                  (r.state='inbox' OR (r.state='shaping' AND r.spec_rev=0 AND NOT EXISTS(
                    SELECT 1 FROM work_tickets t WHERE t.request_id=r.id
                    AND (r.origin IS NULL OR t.state NOT IN ('cancelled','superseded'))))))
                  OR (r.state='shaping' AND s.status='ready')) ORDER BY r.updated_at,r.id`,
      )
      .all()
      .flatMap(({ id }) => {
        const r = requestTx(c, id);
        if (r === null) return [];
        // A Request waiting for its turn in a group is not shaped yet.
        if (heldByGroupTx(c, id) !== null) return [];
        // A conversation stopped at the round limit waits for a person: its planner does not run.
        const o = originOf(c, id);
        return o !== null && undecidedTx(c, o.link_id, o.ask_id) !== null ? [] : [r];
      }),
  );
}

export function workHasCoordinator(db: ProjectDb, r: Request): boolean {
  return read(db, (c) => coordinatorAt(db, c, r.chat_id, r.created_seq));
}

/** Whether some enrolled Coordinator may shape in chat `chat` (as of message `made`). */
export function coordinatorAt(
  db: ProjectDb,
  c: Database,
  chat: string,
  made: number | null,
): boolean {
  return coordinatorFrom(db, c, coordinatorCandidates(c), chat, made);
}

/** The enrolled Coordinators, once each, when the project has its one repository and a profile for it. */
export function coordinatorCandidates(c: Database): string[] {
  const configured = c
    .query<{ x: number }, []>(
      `SELECT (SELECT count(*) FROM work_repos)=1 AND EXISTS(
            SELECT 1 FROM work_profiles p JOIN work_repos r ON p.repo=r.name) AS x`,
    )
    .get()?.x;
  if (configured !== 1) return [];
  const pairs = c
    .query<{ agent_id: string; device_id: string }, [string]>(
      `SELECT w.agent_id AS agent_id, w.device_id AS device_id FROM work_runners w JOIN functional_roles f
            ON f.principal_id=w.agent_id AND f.role=?1 WHERE w.revoked_at IS NULL ORDER BY w.agent_id`,
    )
    .all(ROLE);
  const agents: string[] = [];
  for (const { agent_id: agent, device_id: device } of pairs) {
    if (agents.at(-1) !== agent && runnerTx(c, agent, device) !== null) agents.push(agent);
  }
  return agents;
}

/** Whether one of `agents` may shape in chat `chat` (as of message `made`). */
export function coordinatorFrom(
  db: ProjectDb,
  c: Database,
  agents: readonly string[],
  chat: string,
  made: number | null,
): boolean {
  for (const agent of agents) {
    try {
      authorizedPlace(c, db, chat, made, { actor: agent, role: ROLE, now: clock(db) });
      return true;
    } catch (e) {
      if (!isKind(e, "forbidden") && !isKind(e, "work_rule")) throw e;
    }
  }
  return false;
}

/** Move Request `r` to `state` with a journal entry `op` (its note and line). */
export function record(
  c: Database,
  r: Request,
  state: string,
  by: By,
  op: string,
  note: string | null,
  line: string | null,
  /** False when the caller tells the asking project itself (an answer without work). */
  tell = true,
): void {
  c.query("UPDATE work_requests SET state=?2,rev=rev+1,updated_at=?3 WHERE id=?1").run(
    r.id,
    state,
    by.now,
  );
  logTx(c, "request", r.id, r.rev + 1, op, by.actor, [r.state, state], note, line, by.now);
  changedTx(c, "request", r.id, r.chat_id, state, r.rev + 1, by.now);
  if (tell && state !== r.state) askStateTx(c, r.id, state, by.now);
}

/** A new line from `template`, as a reply in thread `thread`. */
export function lineOf(template: Post, thread: string): Post {
  return { ...template, msg: { ...template.msg, id: ulid(), thread_id: thread, reply_to: thread } };
}

/** `by` is a person who may change Request `r`. */
export function human(c: Database, project: string, r: Request, by: By): void {
  const person = c
    .query<{ x: number }, [string]>(
      "SELECT EXISTS(SELECT 1 FROM principals WHERE id=?1 AND kind='human' AND removed_at IS NULL) AS x",
    )
    .get(by.actor)?.x;
  if (person !== 1) throw new StoreError({ kind: "forbidden" });
  senderTx(c, project, r.chat_id, by, r.created_seq);
}
