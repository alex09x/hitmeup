/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The rounds of a chain of asks (the first ask and the asks that refer back to
-- it), kept on both sides from the same events so the count is the same: a
-- round is a question of the asked project's planner and the asking project's
-- answer, or an answer without work and a new ask on the same topic.
-- asked_question: the last question of the asked project's planner;
-- asked_answer: its last answer without work (a question never replaces it).
-- pending: the half of a round that has happened ('question' or 'answer').
-- stopped_at: set at the limit; decision: what a person of the asking project
-- decided then ('accept' B's answer, or order the 'work').
CREATE TABLE work_ask_chains (
  link_id TEXT NOT NULL,
  root_ask TEXT NOT NULL,
  rounds INTEGER NOT NULL DEFAULT 0,
  pending TEXT CHECK(pending IS NULL OR pending IN ('question','answer')),
  asked_question TEXT,
  asked_answer TEXT,
  asking_position TEXT,
  stopped_at INTEGER,
  decision TEXT CHECK(decision IS NULL OR decision IN ('accept','work')),
  PRIMARY KEY (link_id, root_ask)
);
