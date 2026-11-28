/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `ask --collect`: answers collected from a question's woken recipients
// (hitmeup-store project/collections.rs). For now what a send writes; the
// reads and the close come with the rest of the module.

import type { Database } from "bun:sqlite";
import { ulid } from "@hitmeup/proto";

/** Open the collection of `question`, its respondents frozen now. */
export function openTx(
  c: Database,
  question: string,
  author: string,
  until: number,
  respondents: readonly string[],
): void {
  const id = ulid();
  c.query(
    "INSERT INTO collections(id, question_id, author_id, closes_at) VALUES (?1,?2,?3,?4)",
  ).run(id, question, author, until);
  const add = c.query(
    "INSERT OR IGNORE INTO collection_answers(collection_id, principal_id) VALUES (?1,?2)",
  );
  for (const p of respondents) add.run(id, p);
}

/** A reply to a collecting question fills its sender's slot while it is open. */
export function answerTx(
  c: Database,
  question: string,
  sender: string,
  answer: string,
  now: number,
): void {
  c.query(
    `UPDATE collection_answers SET answer_id=?3, answered_at=?4
         WHERE principal_id=?2 AND collection_id IN (
           SELECT id FROM collections WHERE question_id=?1 AND closed_at IS NULL AND closes_at > ?4)`,
  ).run(question, sender, answer, now);
}
