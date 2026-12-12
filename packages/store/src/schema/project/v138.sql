/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- How many times group review reopened this done Ticket as a fix. The setting
-- `group_reopens_max` caps it: at the limit the next group-review return leaves
-- the Ticket done and a person decides. A reopening by the group's CI does not
-- count. This migration has no Rust counterpart.
ALTER TABLE work_tickets ADD COLUMN group_reopens INTEGER NOT NULL DEFAULT 0;
