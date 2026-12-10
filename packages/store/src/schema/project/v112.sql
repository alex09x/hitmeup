/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- Plan reviews: a reviewer agent of another model family reads the draft plan
-- of a Request (one spec revision) and says approve, return or person. One
-- row is one review Run; its lease is renewed like a Shape Run's.
--   round: the review's number among the Request's reviews (1 for the first).
--   family: the reviewer's model family, kept as the Run saw it.
--   fence: the Request's revision the Run was claimed at.
--   verdict: approve, return or person; reason holds its why or remarks, and
--     question the JSON of the card for a person (null otherwise).
CREATE TABLE work_plan_reviews (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES work_requests(id),
  spec_rev INTEGER NOT NULL,
  round INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running','done','failed','expired','retired')),
  agent_id TEXT NOT NULL REFERENCES principals(id),
  device_id TEXT NOT NULL,
  family TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  fence INTEGER NOT NULL,
  claim_key TEXT NOT NULL,
  claim_digest BLOB NOT NULL,
  verdict TEXT CHECK (verdict IS NULL OR verdict IN ('approve','return','person')),
  reason TEXT,
  question TEXT,
  end_key TEXT,
  end_digest BLOB,
  outcome TEXT,
  created_at INTEGER NOT NULL,
  ended_at INTEGER,
  UNIQUE (device_id, claim_key)
) STRICT;
CREATE UNIQUE INDEX work_plan_review_active ON work_plan_reviews(request_id) WHERE state='running';
CREATE INDEX work_plan_review_expiry ON work_plan_reviews(lease_until) WHERE state='running';
CREATE INDEX work_plan_review_spec ON work_plan_reviews(request_id, spec_rev);
