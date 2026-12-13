/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

ALTER TABLE work_tickets ADD COLUMN review_rounds INTEGER NOT NULL DEFAULT 0 CHECK (review_rounds >= 0);
ALTER TABLE work_tickets ADD COLUMN review_cap_fix INTEGER NOT NULL DEFAULT 0 CHECK (review_cap_fix IN (0,1));

CREATE TABLE work_review_minor_findings (
  ticket_id TEXT NOT NULL REFERENCES work_tickets(id),
  observation TEXT NOT NULL,
  PRIMARY KEY (ticket_id, observation)
) STRICT;

ALTER TABLE work_review_followups ADD COLUMN request_id TEXT REFERENCES work_requests(id);

-- A review-cap escalation uses the existing return-limit cause with a
-- recommendation-only policy. Keep historical lead rows in their original table.
ALTER TABLE work_lead_runs ADD COLUMN review_cap INTEGER NOT NULL DEFAULT 0 CHECK (review_cap IN (0,1));
