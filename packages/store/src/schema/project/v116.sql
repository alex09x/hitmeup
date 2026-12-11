/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The question round of a planner Run as an input of the plan review Run.
--   work_plan_reviews.input: what the review reads, `plan` (every row made
--     before) or `questions` (the question round of the Request).
--   work_shape_answers: per question of a reviewed round, who answers it and
--     why. `reviewer`: the reviewer answered it (option, why, agent_id).
--     `person`: it is left for a person; why is the reason the reviewer gave
--     for the hand-over (or why the whole round went to a person), option and
--     agent_id stay null until the person answers it. When the person answers,
--     why becomes the person's reason for the option and handover keeps the
--     reason the question was left to a person.
--   work_shapes.status `review`: the round waits for the review Run.
ALTER TABLE work_plan_reviews ADD COLUMN input TEXT NOT NULL DEFAULT 'plan'
  CHECK (input IN ('plan', 'questions'));
CREATE TABLE work_shape_answers (
  request_id TEXT NOT NULL REFERENCES work_requests(id),
  question INTEGER NOT NULL CHECK (question >= 1),
  answered_by TEXT NOT NULL CHECK (answered_by IN ('reviewer', 'person')),
  agent_id TEXT REFERENCES principals(id),
  review_id TEXT REFERENCES work_plan_reviews(id),
  option INTEGER CHECK (option IS NULL OR option >= 1),
  why TEXT NOT NULL CHECK (length(why) <= 64000),
  handover TEXT CHECK (handover IS NULL OR length(handover) <= 64000),
  PRIMARY KEY (request_id, question)
) STRICT;
