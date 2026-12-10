/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The branch of a group is made on the remote from the repository base when
-- the group starts, before its first Request is shaped. request_groups.
-- branch_made_at is when the Queue reported it made (NULL: not yet; the
-- Requests of the group wait). A group whose Tickets already landed on its
-- branch has it.
ALTER TABLE request_groups ADD COLUMN branch_made_at INTEGER;
UPDATE request_groups SET branch_made_at = updated_at
 WHERE branch IS NOT NULL
   AND EXISTS (SELECT 1 FROM work_queue q WHERE q.group_branch = request_groups.branch);
