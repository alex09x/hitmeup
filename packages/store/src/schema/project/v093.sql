/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The landing mode a person chose when accepting a Ticket. The Queue entry
-- does not exist yet at acceptance, so the choice waits here and the Queue
-- copies it to the entry (work_queue.landing) when it takes the Ticket. A
-- Ticket with no row lands as its repository's mode says.
CREATE TABLE work_ticket_landing (
  ticket_id TEXT PRIMARY KEY REFERENCES work_tickets(id) ON DELETE CASCADE,
  landing TEXT NOT NULL CHECK (landing IN ('direct','pr_green','pr_person','branch'))
) WITHOUT ROWID;
