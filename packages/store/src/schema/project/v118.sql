/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- Chain asks: a chain rule of the project (a group's release, a Request
-- closed as Done) asks a linked project with no Ticket here. Such an ask has
-- a source instead (a group or a Request), the rule and the event that made it
-- (with the link they are its key: the same event and rule send once), and
-- its depth in the chain. A Ticket's ask has none of them and depth 0.
-- 'stopped' ends a chain ask that the depth limit kept from being sent, and
-- 'skipped' one whose link was not active; neither was ever sent.
-- SQLite cannot drop a NOT NULL or change a CHECK, so the table is made again;
-- nothing refers to it.
CREATE TABLE work_asks_new(
    link_id TEXT NOT NULL,
    id TEXT NOT NULL,
    ticket_id TEXT REFERENCES work_tickets(id),
    title TEXT NOT NULL,
    text TEXT NOT NULL,
    asker TEXT NOT NULL REFERENCES principals(id),
    asker_name TEXT NOT NULL,
    peer_request TEXT,
    peer_state TEXT,
    outcome TEXT CHECK(outcome IS NULL OR outcome IN ('done','cancelled','withdrawn','revoked',
        'answered','stopped','skipped')),
    outcome_data TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    peer_op INTEGER NOT NULL DEFAULT 0,
    previous_ask TEXT,
    source_kind TEXT CHECK(source_kind IS NULL OR source_kind IN ('group','request')),
    source_id TEXT,
    rule_id TEXT,
    event_key TEXT,
    depth INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(link_id,id),
    CHECK((ticket_id IS NOT NULL AND source_kind IS NULL AND source_id IS NULL
            AND rule_id IS NULL AND event_key IS NULL AND depth=0)
       OR (ticket_id IS NULL AND source_kind IS NOT NULL AND source_id IS NOT NULL
            AND rule_id IS NOT NULL AND event_key IS NOT NULL AND depth>=1))
) STRICT;
INSERT INTO work_asks_new(link_id,id,ticket_id,title,text,asker,asker_name,peer_request,peer_state,
    outcome,outcome_data,created_at,updated_at,peer_op,previous_ask)
  SELECT link_id,id,ticket_id,title,text,asker,asker_name,peer_request,peer_state,
    outcome,outcome_data,created_at,updated_at,peer_op,previous_ask FROM work_asks;
DROP TABLE work_asks;
ALTER TABLE work_asks_new RENAME TO work_asks;
-- A Ticket holds at most one open ask; a chain ask holds no Ticket.
CREATE UNIQUE INDEX work_asks_open_one ON work_asks(ticket_id)
    WHERE outcome IS NULL AND ticket_id IS NOT NULL;
CREATE INDEX work_asks_ticket ON work_asks(ticket_id);
CREATE INDEX work_asks_source ON work_asks(source_kind,source_id) WHERE source_kind IS NOT NULL;

-- A Request made here from a chain ask: its depth in the chain (0: not a
-- chain ask, and every Request before this) and the name of its source there.
ALTER TABLE work_ask_origins ADD COLUMN depth INTEGER NOT NULL DEFAULT 0;
ALTER TABLE work_ask_origins ADD COLUMN chain_source TEXT;

-- The lines a chain ask writes on its source card (a group or a Request):
-- where the request went, how it ended (with its result), or why it was not
-- sent. One line of each kind per ask, so a repeated event or update writes
-- nothing. message_id: the line in the Request's thread, when one was written.
CREATE TABLE work_chain_lines(
    seq INTEGER PRIMARY KEY,
    source_kind TEXT NOT NULL CHECK(source_kind IN ('group','request')),
    source_id TEXT NOT NULL,
    link_id TEXT NOT NULL,
    ask_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    message_id TEXT,
    created_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX work_chain_lines_once ON work_chain_lines(link_id,ask_id,kind);
CREATE INDEX work_chain_lines_source ON work_chain_lines(source_kind,source_id,seq);
