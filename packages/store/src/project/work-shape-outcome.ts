/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How a Shape Run ends, and what a person does with its outcome
// (hitmeup-store project/work_shape/outcome.rs and activity.rs): questions
// or a draft, a failure counted up to MAX_FAILURES, a person's answers, a
// returned draft (up to MAX_RETURNS) and the lease's expiry. The activity the
// shaping device reports is work-shape-activity.ts.

import type { Database } from "bun:sqlite";
import { type Answer, delegation, ulid } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { sameBytes } from "../ops.ts";
import { immediate } from "../tx.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { atRev, type By, type Post, type Request, requestTx } from "./work.ts";
import { originOf } from "./work-ask.ts";
import { askAnsweredTx } from "./work-ask-answer.ts";
import { noteAnswerTx, reachedTx, STOPPED } from "./work-ask-rounds.ts";
import { postPlannerTx } from "./work-ask-thread.ts";
import { autoBuildTx } from "./work-auto.ts";
import { finish, validateReturn } from "./work-comment-outcomes.ts";
import { blocked, manualRecovery, pending } from "./work-comments.ts";
import { inbound, openingCommit } from "./work-delegate.ts";
import { lineTx } from "./work-run-end.ts";
import { rule } from "./work-sender.ts";
import { getShape, human, lineOf, MAX_FAILURES, MAX_RETURNS, record } from "./work-shape.ts";
import { findShapeRun, liveShape, sameDevice } from "./work-shape-attempts.ts";
import { journal } from "./work-sources.ts";

export type ShapeEnd =
  | {
      kind: "questions";
      base: string;
      questions: string;
      lines: readonly string[];
      /** Set for a Request that came by an ask: the questions go to its thread, as this planner message. */
      thread?: { text: string; author: string; project: string };
    }
  | { kind: "draft"; base: string; spec: string; plan: string }
  | { kind: "answer"; text: string; author: string; project: string }
  | { kind: "failed"; why: string }
  | { kind: "rejected"; why: string };

export interface ShapeReply {
  answers: readonly Answer[];
  key: string;
  digest: Uint8Array;
  session: string;
  post: Post | null;
  max: number;
  report?: string | null; // From the machine: missing knowledge-base entries and why; kept in the outcome, posted.
}

const gone = () => new StoreError({ kind: "run_gone" });

/** The saved outcome when `reply` repeats Shape Run `id`'s end. */
function endAgain(c: Database, id: string, reply: ShapeReply): string | null {
  const saved = c
    .query<{ end_key: string; end_digest: Uint8Array; outcome: string }, [string]>(
      "SELECT end_key,end_digest,outcome FROM work_shape_runs WHERE id=?1 AND end_key IS NOT NULL",
    )
    .get(id);
  if (saved === null) return null;
  if (saved.end_key !== reply.key) throw gone();
  if (sameBytes(saved.end_digest, reply.digest)) return saved.outcome;
  throw new StoreError({ kind: "idempotency_key_reused" });
}

/** Why plan `plan` names a profile outside `profiles`, when it does. */
function profileError(c: Database, plan: string, profiles: string): string | null {
  const row = c
    .query<{ n: number; profile: string }, [string, string]>(
      `SELECT t.key+1 AS n, t.value->>'profile' AS profile FROM json_each(?1) t WHERE NOT EXISTS(
        SELECT 1 FROM json_each(?2) p WHERE p.value->>'name'=t.value->>'profile' COLLATE BINARY) ORDER BY t.key LIMIT 1`,
    )
    .get(plan, profiles);
  return row === null
    ? null
    : `Plan Ticket ${row.n} profile '${row.profile}' is outside the approved profile list.`;
}

/** Why a planner cannot answer a Request without work. */
const NO_ORIGIN = "Only a Request that came from another project can be answered without work.";

/**
 * The planner answers Request `r` (which came in by an ask) without work: the
 * answer is a planner message in the ask thread, the Request ends with no
 * Tickets, and the asking project is told the outcome `answered` with the text.
 */
function answered(
  db: ProjectDb,
  tx: Database,
  r: Request,
  by: By,
  reply: ShapeReply,
  end: { text: string; author: string; project: string },
): string {
  const o = originOf(tx, r.id);
  if (o === null) throw rule(NO_ORIGIN);
  postPlannerTx(
    tx,
    o,
    { id: ulid(), author: end.author, author_project: end.project, text: end.text },
    by.now,
  );
  noteAnswerTx(tx, o.link_id, o.ask_id, end.text);
  tx.query("UPDATE work_shapes SET status='answered',failed=0,why=NULL WHERE request_id=?1").run(
    r.id,
  );
  const body = `${r.code}: Answered by the planner without work. The Request is done.`;
  const line = reply.post === null ? null : lineTx(db, tx, reply.post, body, reply.max);
  record(tx, r, "done", by, "shape_answered", cut(end.text), line, false);
  askAnsweredTx(tx, r.id, end.text, by.now);
  return "answered";
}

/** The first 500 characters of `text`, as the note of a journal entry. */
const cut = (text: string): string => [...text.trim()].slice(0, 500).join("");

/** A failed Shape Run: counted, and after MAX_FAILURES a person writes the spec. The status it leaves. */
function shapeFailed(
  db: ProjectDb,
  tx: Database,
  r: Request,
  by: By,
  post: Post | null,
  max: number,
  why: string,
): string {
  const shape = getShape(tx, r.id);
  if (shape === null) throw gone();
  const failed = shape.failed + 1;
  const [status, next] =
    failed >= MAX_FAILURES
      ? ["manual", "A person writes the spec."]
      : ["ready", "The Coordinator can try again."];
  tx.query("UPDATE work_shapes SET status=?2,failed=?3,why=?4 WHERE request_id=?1").run(
    r.id,
    status,
    failed,
    why,
  );
  const line =
    post === null ? null : lineTx(db, tx, post, `${r.code}: Shape Run failed. ${why} ${next}`, max);
  record(tx, r, "shaping", by, "shape_failed", why, line);
  return status;
}

/** End Shape Run `id` (fence `fence`) as `end` says; the outcome (JSON), the same on a repeat. */
export function workShapeEnd(
  db: ProjectDb,
  id: string,
  fence: number,
  asked: By,
  reply: ShapeReply,
  end: ShapeEnd,
): string {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const by: By = { ...asked, now: clock(db) };
      const run = findShapeRun(tx, id);
      if (run === null) throw gone();
      sameDevice(tx, by, reply.session, run);
      if (fence !== run.request_rev) throw gone();
      const saved = endAgain(tx, id, reply);
      if (saved !== null) return saved;
      const r = liveShape(tx, db, run, fence, by, reply.session);
      const shape = getShape(tx, r.id);
      if (shape === null) throw gone();
      const base = end.kind === "questions" || end.kind === "draft" ? end.base : null;
      if (base !== null) {
        if (!delegation.sha(base)) {
          throw new StoreError({
            kind: "invalid",
            message: "A Shape Run needs a full base commit id.",
          });
        }
        const d = inbound(tx, r.id);
        if (d !== null && base !== openingCommit(tx, d)) {
          throw rule("Shape this delegation at its approved starting commit.");
        }
      }
      let invalid: string | null = null;
      const origin = originOf(tx, r.id);
      const talks = end.kind === "questions" || end.kind === "answer";
      // At the round limit (and once the work is ordered) the planner plans: no question, no answer.
      if (talks && origin !== null && reachedTx(tx, origin.link_id, origin.ask_id)) {
        invalid = STOPPED;
      } else if (end.kind === "questions") {
        if (origin !== null) {
          if (end.thread === undefined)
            invalid = "The questions of an ask Request go to its thread.";
        } else if (shape.round > 0 || (shape.returns > 0 && !pending(tx, r.id))) {
          invalid =
            "Only one round of questions is allowed. Put any remaining unknowns in Assumptions.";
        }
      } else if (end.kind === "draft") invalid = profileError(tx, end.plan, run.profiles);
      else if (end.kind === "answer") {
        if (origin === null) invalid = NO_ORIGIN;
      } else invalid = end.why;
      let status: string;
      let why: string | null = null;
      if (invalid !== null) {
        status = shapeFailed(db, tx, r, by, reply.post, reply.max, invalid);
        why = invalid;
      } else if (end.kind === "questions" && origin !== null && end.thread !== undefined) {
        postPlannerTx(
          tx,
          origin,
          {
            id: ulid(),
            author: end.thread.author,
            author_project: end.thread.project,
            text: end.thread.text,
            question: true,
          },
          by.now,
        );
        tx.query(
          "UPDATE work_shapes SET status='asking',round=round+1,questions=NULL,reply=NULL,failed=0,why=NULL WHERE request_id=?1",
        ).run(r.id);
        status = "asking";
      } else if (end.kind === "questions") {
        tx.query(
          "UPDATE work_shapes SET status='questions',round=1,questions=?2,failed=0,why=NULL WHERE request_id=?1",
        ).run(r.id, end.questions);
        if (reply.post !== null) {
          for (const body of end.lines)
            lineTx(db, tx, lineOf(reply.post, r.thread_id), body, reply.max);
        }
        status = "questions";
      } else if (end.kind === "draft") {
        tx.query("UPDATE work_requests SET spec=?2,spec_rev=spec_rev+1 WHERE id=?1").run(
          r.id,
          end.spec,
        );
        tx.query(
          "UPDATE work_shapes SET status='draft',plan=?2,reply=NULL,failed=0,why=NULL WHERE request_id=?1",
        ).run(r.id, end.plan);
        status = "draft";
      } else if (end.kind === "answer") {
        status = answered(db, tx, r, by, reply, end);
      } else throw new Error("unreachable: a failed end is invalid");
      if (invalid === null && status !== "answered") {
        let body = `${r.code}: Spec revision ${r.spec_rev + 1} and its draft Ticket plan wait for approval.`;
        if (status === "asking")
          body = `${r.code}: The planner asked its questions in the ask thread and waits for the reply.`;
        else if (status === "questions") body = `${r.code}: Question round 1 waits for a person.`;
        const line = reply.post === null ? null : lineTx(db, tx, reply.post, body, reply.max);
        record(tx, r, "shaping", by, "shape_finished", null, line);
      }
      const state = invalid !== null ? "failed" : "done";
      if (status === "draft") finish(tx, "request", r.id, id, by, reply.answers);
      else if (end.kind === "draft" || end.kind === "rejected")
        validateReturn(tx, r.id, id, reply.answers);
      else if (reply.answers.length > 0) {
        throw new StoreError({
          kind: "invalid",
          message: "Only a terminal draft gives comment answers.",
        });
      }
      const report = reply.report ?? undefined;
      if (report !== undefined && reply.post !== null)
        lineTx(
          db,
          tx,
          lineOf(reply.post, r.thread_id),
          `${r.code}: Run report: ${report}`,
          reply.max,
        );
      journal(tx, r.id, r.rev + 1, id);
      tx.query(
        "UPDATE work_shape_runs SET state=?2,base_sha=?3,end_key=?4,end_digest=?5 WHERE id=?1",
      ).run(id, state, base, reply.key, reply.digest);
      let request_state = status === "answered" ? "done" : "shaping";
      let rev = r.rev + 1;
      // A trusted issue's draft is approved by itself; anything that needs a person stays a draft.
      if (status === "draft" && r.auto && autoBuildTx(db, tx, r, by, reply.post, reply.max)) {
        request_state = "building";
        rev = requestTx(tx, r.id)?.rev ?? rev;
      }
      const json = JSON.stringify({ request_state, shape: status, rev, why, report });
      tx.query("UPDATE work_shape_runs SET outcome=?2 WHERE id=?1").run(id, json);
      return json;
    }),
  );
}

/** Expire Shape Run `id` if its lease ended; whether it did. */
export function workShapeExpire(
  db: ProjectDb,
  id: string,
  post: Post | null,
  max: number,
): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const now = clock(db);
      const run = findShapeRun(tx, id);
      if (run === null || run.state !== "running" || run.lease_until > now) return false;
      tx.query("UPDATE work_shape_runs SET state='expired' WHERE id=?1").run(id);
      const r = requestTx(tx, run.request_id);
      if (r === null) throw new StoreError({ kind: "not_found" });
      if (r.rev === run.request_rev && !r.cancel_pending && r.state === "shaping") {
        shapeFailed(
          db,
          tx,
          r,
          { actor: run.agent_id, role: null, now },
          post,
          max,
          "The shape lease expired.",
        );
        journal(tx, r.id, r.rev + 1, id);
      }
      return true;
    }),
  );
}

/** A person answers question round `round` of Request `id` (at revision `rev`). */
export function workShapeAnswer(
  db: ProjectDb,
  id: string,
  rev: number,
  round: number,
  answers: string,
  by: By,
  post: Post,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      const r = requestTx(tx, id);
      if (r === null) throw new StoreError({ kind: "not_found" });
      atRev(r.rev, rev);
      human(tx, db.projectId, r, by);
      const shape = getShape(tx, id);
      if (shape === null) throw rule("There is no pending question round.");
      if (
        r.cancel_pending ||
        r.state !== "shaping" ||
        shape.status !== "questions" ||
        shape.round !== round
      ) {
        throw rule("This question round is no longer pending.");
      }
      tx.query("UPDATE work_shapes SET status='ready',answers=?2,failed=0 WHERE request_id=?1").run(
        id,
        answers,
      );
      const line = lineTx(db, tx, post, null, [...post.msg.body].length);
      record(tx, r, "shaping", by, "shape_answer", null, line);
    }),
  );
}

/** A person returns the draft of Request `id` with `note`. */
export function workShapeReturn(
  db: ProjectDb,
  id: string,
  rev: number,
  note: string,
  by: By,
  post: Post,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      if (getShape(tx, id)?.status === "manual") {
        throw rule("Retry a manual draft with comment-return to carry its remaining conversation.");
      }
      returnShapeTx(db, tx, id, rev, note, by, post);
    }),
  );
}

/** Return the draft of Request `id` inside `tx`: the Coordinator shapes it again with `note`. */
export function returnShapeTx(
  db: ProjectDb,
  tx: Database,
  id: string,
  rev: number,
  note: string,
  by: By,
  post: Post,
): void {
  const r = requestTx(tx, id);
  if (r === null) throw new StoreError({ kind: "not_found" });
  atRev(r.rev, rev);
  human(tx, db.projectId, r, by);
  if (blocked(tx, id) && !pending(tx, id))
    throw rule("Settle the open comments or return them with the draft.");
  const shape = getShape(tx, id);
  if (shape === null) throw rule("There is no draft to return.");
  const draft = shape.status === "draft" || (shape.plan !== null && manualRecovery(tx, id));
  if (r.state !== "shaping" || r.cancel_pending || !draft)
    throw rule("There is no draft to return.");
  if (shape.returns >= MAX_RETURNS)
    throw rule("Three draft returns are used. Write the spec by hand.");
  tx.query(
    "UPDATE work_shapes SET status='ready',returns=returns+1,failed=0,feedback=?2 WHERE request_id=?1",
  ).run(id, note);
  const line = lineTx(db, tx, post, null, [...post.msg.body].length);
  record(tx, r, "shaping", by, "shape_return", note, line);
}
