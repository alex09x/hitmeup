/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A reviewed question round as the Request's wire shape shows it: per question
// who answered it (`reviewer` or `person`), the option, and the why; and which
// questions are still open for a person.

import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { workShapeAnswerRecords } from "@hitmeup/store/src/project/work-shape-qreview.ts";
import { name } from "./view.ts";

type Json = Record<string, unknown>;

/**
 * The per-question record of Request `id`'s round, added to its shape view:
 * `reviewed` (every question, in order) and `open` (the questions, from 1,
 * that wait for a person). Empty when no reviewer or person has been recorded.
 */
export function roundView(db: ProjectDb, id: string): Json {
  const kept = workShapeAnswerRecords(db, id);
  return {
    reviewed: kept.map((a) => ({
      question: a.question,
      answered_by: a.answered_by,
      // Who answered; null while a person has not.
      agent: a.agent_id === null ? null : (name(db, a.agent_id) ?? a.agent_id),
      option: a.option,
      why: a.why,
      // Why the question was left to a person, once a person has answered it.
      handover: a.handover,
    })),
    open: kept.filter((a) => a.option === null).map((a) => a.question),
  };
}
