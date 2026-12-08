/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- An ask may refer to the previous ask of the same Ticket to the same project
-- (an objection): the chain is kept on both sides for the round count. NULL is
-- the first ask of a chain, and every ask made before this.
ALTER TABLE work_asks ADD COLUMN previous_ask TEXT;
ALTER TABLE work_ask_origins ADD COLUMN previous_ask TEXT;
