/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- Escalation after repeated failed reviews. A Ticket whose reviews failed the
-- configured number of times in a row is built once more by a stronger agent
-- (`escalated`, until a review passes); if that build fails review too, it
-- waits for a person. A group with a Ticket that waits for a person waits as
-- well: `wait_reason` says why while its state is `waiting_for_person` for
-- that cause (null for the other causes of that state).
ALTER TABLE work_tickets ADD COLUMN escalated INTEGER NOT NULL DEFAULT 0;
ALTER TABLE request_groups ADD COLUMN wait_reason TEXT;
