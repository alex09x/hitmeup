/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The source Ticket of a follow-up Request: a review of a Ticket that had not reached Done
-- opened this Request (not the local follow-up of the Ticket's own Request). Every Ticket later
-- made in the Request waits for the source unless the source is Done at that moment; a source
-- that is Done when the follow-up opens is not recorded.
-- This migration has no Rust counterpart.
CREATE TABLE work_request_sources (
    request_id TEXT PRIMARY KEY REFERENCES work_requests(id),
    ticket_id TEXT NOT NULL REFERENCES work_tickets(id)
) STRICT;
