/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- A group in work lands on a branch of its own. request_groups.branch is that
-- branch (named after the group's code, set when the group starts);
-- work_queue.group_branch is the branch an entry's Ticket lands on instead of
-- the repository base (NULL: the base, as before).
ALTER TABLE request_groups ADD COLUMN branch TEXT;
ALTER TABLE work_queue ADD COLUMN group_branch TEXT;
