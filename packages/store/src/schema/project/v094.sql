/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- What the Queue reported of a GitHub landing, on the queue entry.
-- gh_state: waiting (a PR waits on GitHub), merged, closed (PR closed without
--   merge), red (a GitHub check failed), conflict, or branch (pushed to the
--   Ticket's branch only); NULL when the entry never landed through GitHub;
-- pr_number, pr_url: the PR; gh_branch, gh_branch_url: the Ticket's branch;
-- gh_why: the reason a returned Ticket carries;
-- folder_note: the working folder's base branch was left alone (uncommitted changes).
ALTER TABLE work_queue ADD COLUMN gh_state TEXT
  CHECK (gh_state IS NULL OR gh_state IN ('waiting','merged','closed','red','conflict','branch'));
ALTER TABLE work_queue ADD COLUMN pr_number INTEGER;
ALTER TABLE work_queue ADD COLUMN pr_url TEXT;
ALTER TABLE work_queue ADD COLUMN gh_branch TEXT;
ALTER TABLE work_queue ADD COLUMN gh_branch_url TEXT;
ALTER TABLE work_queue ADD COLUMN gh_why TEXT;
ALTER TABLE work_queue ADD COLUMN folder_note TEXT;
