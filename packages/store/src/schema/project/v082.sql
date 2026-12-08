/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- Asks between projects: a Ticket of this project asks a linked project for
-- work through a Request there. Separate from delegation.

-- The ask out, in the asking project: one row per ask, open while outcome is
-- NULL. The peer's Request code and its last known state are what the board
-- shows; outcome_data is JSON (the landed commits of a done Request, or the
-- last note of a cancelled one).
CREATE TABLE work_asks(
    link_id TEXT NOT NULL,
    id TEXT NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES work_tickets(id),
    title TEXT NOT NULL,
    text TEXT NOT NULL,
    asker TEXT NOT NULL REFERENCES principals(id),
    asker_name TEXT NOT NULL,
    peer_request TEXT,
    peer_state TEXT,
    outcome TEXT CHECK(outcome IS NULL OR outcome IN ('done','cancelled','withdrawn','revoked')),
    outcome_data TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(link_id,id)
) STRICT;
-- A Ticket holds at most one open ask.
CREATE UNIQUE INDEX work_asks_open_one ON work_asks(ticket_id) WHERE outcome IS NULL;
CREATE INDEX work_asks_ticket ON work_asks(ticket_id);

-- The origin of a Request in the asked project: who asked, and from which
-- Ticket. (link_id,ask_id) is unique, so an offer received again finds it.
CREATE TABLE work_ask_origins(
    request_id TEXT NOT NULL PRIMARY KEY REFERENCES work_requests(id),
    link_id TEXT NOT NULL,
    ask_id TEXT NOT NULL,
    origin_project TEXT NOT NULL,
    origin_ticket TEXT NOT NULL,
    origin_title TEXT NOT NULL,
    asker TEXT NOT NULL,
    undeliverable INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX work_ask_origins_ask ON work_ask_origins(link_id,ask_id);

-- The thread of an ask, the same rows on both sides. The asked project
-- numbers the messages (position); one of the asking project's own waits
-- with a NULL position until the answer carries its number.
CREATE TABLE work_ask_messages(
    link_id TEXT NOT NULL,
    ask_id TEXT NOT NULL,
    id TEXT NOT NULL,
    author TEXT NOT NULL,
    author_project TEXT NOT NULL,
    position INTEGER,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(link_id,ask_id,id)
) STRICT;
CREATE UNIQUE INDEX work_ask_messages_position ON work_ask_messages(link_id,ask_id,position)
    WHERE position IS NOT NULL;

-- What each side has to tell the other, in order, one in flight per ask and
-- direction ('out': from the asking project, 'in': from the asked one).
CREATE TABLE work_ask_outbox(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    link_id TEXT NOT NULL,
    ask_id TEXT NOT NULL,
    direction TEXT NOT NULL CHECK(direction IN ('out','in')),
    event TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    asked_at INTEGER,
    sent_at INTEGER,
    next_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX work_ask_outbox_due ON work_ask_outbox(sent_at,next_at);
