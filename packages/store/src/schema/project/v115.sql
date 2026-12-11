/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- Lead Runs: when reviews cannot settle a Ticket, it waits for the lead
-- (work_tickets.waits = 'lead') and a lead Run is opened for it. A runner of
-- the coordinator role claims it, renews its lease like a Shape Run's, and
-- ends it with one decision (or a failure). One row is one lead round.
--   ticket_rev: the Ticket's revision when the round was opened.
--   round: the round's number among the Ticket's lead rounds (1 for the first).
--   cause: why the Ticket came to the lead.
--   state: open (waits for a claim), claimed (a lead holds its lease), done
--     (a decision), expired (its lease ended), failed (the lead gave up),
--     retired (the Ticket stopped waiting for the lead before a claim).
--   fence: the Ticket's revision the Run was claimed at; candidate_id the
--     candidate the Ticket had then (the lead's accept must name it).
--   decision: the decision as JSON; why: the failure, or why it expired.
--   created: the ids of the Tickets a split decision made, as a JSON array
--     (a replay of the end returns them again).
--   answer: a person's answer to an `ask` decision as JSON (option, text),
--     with who gave it and when.
-- At most one lead Run of a Ticket is open or claimed.
CREATE TABLE work_lead_runs (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES work_tickets(id),
  ticket_rev INTEGER NOT NULL,
  round INTEGER NOT NULL CHECK (round >= 1),
  cause TEXT NOT NULL CHECK (cause IN ('stronger_failed','no_stronger','cannot_check')),
  state TEXT NOT NULL CHECK (state IN ('open','claimed','done','expired','failed','retired')),
  agent_id TEXT REFERENCES principals(id),
  device_id TEXT,
  lease_until INTEGER,
  fence INTEGER NOT NULL DEFAULT 0,
  candidate_id TEXT,
  claim_key TEXT,
  claim_digest BLOB,
  end_key TEXT,
  end_digest BLOB,
  decision TEXT CHECK (decision IS NULL OR json_valid(decision)),
  created TEXT CHECK (created IS NULL OR json_valid(created)),
  why TEXT,
  answer TEXT CHECK (answer IS NULL OR json_valid(answer)),
  answered_by TEXT REFERENCES principals(id),
  answered_at INTEGER,
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  ended_at INTEGER
) STRICT;
CREATE UNIQUE INDEX work_lead_live ON work_lead_runs(ticket_id) WHERE state IN ('open','claimed');
CREATE UNIQUE INDEX work_lead_claim ON work_lead_runs(device_id, claim_key) WHERE claim_key IS NOT NULL;
CREATE INDEX work_lead_expiry ON work_lead_runs(lease_until) WHERE state='claimed';
CREATE INDEX work_lead_ticket ON work_lead_runs(ticket_id, round);

-- The lead rounds a Ticket used (done, failed or expired lead Runs); the
-- setting `lead_rounds_max` caps them, then the Ticket waits for a person.
ALTER TABLE work_tickets ADD COLUMN lead_rounds INTEGER NOT NULL DEFAULT 0;
