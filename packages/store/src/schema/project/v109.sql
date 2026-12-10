/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The repository a group's release tag belongs to (CI watcher): a tag is
-- matched to a group by repository AND tag, because two repositories of a
-- project may have a tag of the same name. Set when the release Run reports
-- its tag, from the repository the group's Tickets landed in.
ALTER TABLE request_groups ADD COLUMN release_repo TEXT;
UPDATE request_groups SET release_repo = (
  SELECT q.repo FROM work_queue q WHERE q.group_branch = request_groups.branch
   ORDER BY q.id LIMIT 1)
 WHERE release_tag IS NOT NULL AND branch IS NOT NULL;
