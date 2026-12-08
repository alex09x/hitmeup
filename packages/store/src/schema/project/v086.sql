/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- An ask may end with 'answered': the asked project's planner answered it
-- without work, and outcome_data carries the text. SQLite cannot change a
-- CHECK, so the table is made again with the longer list; nothing refers to it.
CREATE TABLE work_asks_new(
    link_id TEXT NOT NULL,
    id TEXT NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES work_tickets(id),
    title TEXT NOT NULL,
    text TEXT NOT NULL,
    asker TEXT NOT NULL REFERENCES principals(id),
    asker_name TEXT NOT NULL,
    peer_request TEXT,
    peer_state TEXT,
    outcome TEXT CHECK(outcome IS NULL OR outcome IN ('done','cancelled','withdrawn','revoked','answered')),
    outcome_data TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    peer_op INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(link_id,id)
) STRICT;
INSERT INTO work_asks_new(link_id,id,ticket_id,title,text,asker,asker_name,peer_request,peer_state,
    outcome,outcome_data,created_at,updated_at,peer_op)
  SELECT link_id,id,ticket_id,title,text,asker,asker_name,peer_request,peer_state,
    outcome,outcome_data,created_at,updated_at,peer_op FROM work_asks;
DROP TABLE work_asks;
ALTER TABLE work_asks_new RENAME TO work_asks;
CREATE UNIQUE INDEX work_asks_open_one ON work_asks(ticket_id) WHERE outcome IS NULL;
CREATE INDEX work_asks_ticket ON work_asks(ticket_id);
