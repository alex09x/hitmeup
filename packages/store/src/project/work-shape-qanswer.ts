/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A person's answer to a question round (hitmeup-store project/work_shape/
// outcome.rs). A round the reviewer handled has a record per question
// (work-shape-qreview.ts): the person answers its open questions only, and the
// answers merge with the reviewer's into one choices array.

import { type shape as protoShape, questionReview } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { effectivePlanApprovalTx } from "./settings.ts";
import { atRev, type By, type Post, requestTx } from "./work.ts";
import { lineTx } from "./work-run-end.ts";
import { rule } from "./work-sender.ts";
import { getShape, human, lineOf, record } from "./work-shape.ts";
import {
  answerRecords,
  choice,
  LINE_MAX,
  nameOf,
  oneLine,
  questionsOf,
  REVIEW,
  type RoundAnswer,
} from "./work-shape-qreview.ts";

const invalid = (message: string) => new StoreError({ kind: "invalid", message });

/** The longest reason a person gives for an option, in characters. */
const WHY_MAX = 16000;
const NO_WHY = "The person gave no reason.";

/** A person's pick: the option and, when given, why it was chosen. */
type Pick = questionReview.PersonChoice & { why: string | null };

/**
 * The picks a person's `answers` JSON holds: option numbers in question order
 * (0: none, no reasons), or `{question, option, why?}` entries.
 */
function picksOf(
  json: string,
  qs: readonly protoShape.Question[],
  kept: readonly RoundAnswer[],
): Pick[] | string {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return "Answers must be a JSON list.";
  }
  if (!Array.isArray(v)) return "Answers must be a JSON list.";
  if (v.length > 0 && v.every((x) => typeof x === "number")) {
    if (v.length !== qs.length) return `Answer the questions in order: ${qs.length} entries.`;
    return (v as number[]).flatMap((option, i) => {
      const mine = kept.find((a) => a.question === i + 1 && a.answered_by === "reviewer");
      return option === 0 || mine?.option === option
        ? []
        : [{ question: i + 1, option, why: null }];
    });
  }
  const picks: Pick[] = [];
  for (const e of v as { question?: unknown; option?: unknown; why?: unknown }[]) {
    if (typeof e?.question !== "number" || typeof e.option !== "number")
      return "Give each answer as a question and an option.";
    if (e.why !== undefined && e.why !== null) {
      if (
        typeof e.why !== "string" ||
        e.why.trim() === "" ||
        [...e.why].length > WHY_MAX ||
        e.why.includes("\0")
      )
        return `Give a reason of one to ${WHY_MAX} characters, or none.`;
    }
    picks.push({
      question: e.question,
      option: e.option,
      why: (e.why as string | null | undefined) ?? null,
    });
  }
  return picks;
}

/**
 * A person answers question round `round` of Request `id` (at revision `rev`);
 * `answers` is the JSON of the choices. A round without a record takes one
 * option per question. A reviewed round takes the open questions only (option
 * numbers in question order with 0 for the others, or `{question, option}`
 * entries, each with an optional `why`) and merges them with the reviewer's
 * into one choices array. The record keeps the person's reason per question
 * (and why the question was left to them); the journal entry and the thread
 * lines name the person and that reason.
 */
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
      const s = getShape(tx, id);
      if (s === null) throw rule("There is no pending question round.");
      // A round in review while plans are no longer reviewed is the person's.
      const asked =
        s.status === "questions" || (s.status === REVIEW && effectivePlanApprovalTx(tx) !== "auto");
      if (r.cancel_pending || r.state !== "shaping" || !asked || s.round !== round)
        throw rule("This question round is no longer pending.");
      const kept = answerRecords(tx, id);
      const shown = () => lineTx(db, tx, post, null, [...post.msg.body].length);
      if (kept.length === 0) {
        tx.query(
          "UPDATE work_shapes SET status='ready',answers=?2,failed=0 WHERE request_id=?1",
        ).run(id, answers);
        record(tx, r, "shaping", by, "shape_answer", null, shown());
        return;
      }
      const qs = questionsOf(s.questions);
      const picks = picksOf(answers, qs, kept);
      if (typeof picks === "string") throw invalid(picks);
      const review = {
        answers: kept.map((a) =>
          a.answered_by === "reviewer" && a.option !== null
            ? { question: a.question, kind: "answer" as const, option: a.option, why: a.why }
            : { question: a.question, kind: "person" as const, why: a.why },
        ),
      };
      const merged = questionReview.mergeAnswers(qs, review, picks);
      if (typeof merged === "string") throw invalid(merged);
      if (merged.open.length > 0)
        throw invalid(`Answer missing for questions ${merged.open.join(", ")}.`);
      const name = nameOf(tx, by.actor);
      const notes: string[] = [];
      for (const p of picks) {
        const handover = kept.find((a) => a.question === p.question)?.why ?? "";
        const why = p.why ?? NO_WHY;
        // `why` becomes the person's reason; the reason the question was theirs moves to `handover`.
        tx.query(
          `UPDATE work_shape_answers SET option=?3,agent_id=?4,handover=why,why=?5
             WHERE request_id=?1 AND question=?2`,
        ).run(id, p.question, p.option, by.actor, why);
        const what = `answered by ${name} (a person): ${choice(qs, p.question, p.option)}`;
        notes.push(
          `Question ${p.question} ${what}. Why: ${oneLine(why)} Left to a person because: ${oneLine(handover)}`,
        );
      }
      tx.query("UPDATE work_shapes SET status='ready',answers=?2,failed=0 WHERE request_id=?1").run(
        id,
        JSON.stringify(merged.choices),
      );
      const first = shown();
      for (const n of notes) {
        const body = oneLine(`${r.code}: ${n}`, LINE_MAX);
        lineTx(db, tx, lineOf(post, r.thread_id), body, LINE_MAX);
      }
      record(tx, r, "shaping", by, "shape_answer", notes.join("\n").slice(0, 8000), first);
    }),
  );
}
