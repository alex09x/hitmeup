/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The end of a group: one review of the whole group branch against the base,
-- one PR with the project's CI, one merge, the issues closed. The columns of
-- request_groups are where those steps stand: review_head is the head of the
-- group branch the review was asked for (review_diff, review_files: what the
-- Queue read from Git), review_passed_at when it passed, pr_* the group's one
-- PR, ci_green_at the green CI of that head, merged_at the merge. A step is
-- repeated safely: each report names the head it is about.
ALTER TABLE request_groups ADD COLUMN review_head TEXT;
ALTER TABLE request_groups ADD COLUMN review_diff TEXT;
ALTER TABLE request_groups ADD COLUMN review_files TEXT;
ALTER TABLE request_groups ADD COLUMN review_passed_at INTEGER;
ALTER TABLE request_groups ADD COLUMN pr_number INTEGER;
ALTER TABLE request_groups ADD COLUMN pr_url TEXT;
ALTER TABLE request_groups ADD COLUMN ci_green_at INTEGER;
ALTER TABLE request_groups ADD COLUMN merged_at INTEGER;
ALTER TABLE request_groups ADD COLUMN merge_sha TEXT;
ALTER TABLE request_groups ADD COLUMN end_note TEXT;
-- When the GitHub issue of a Request was closed after the group's merge.
ALTER TABLE request_group_items ADD COLUMN issue_closed_at INTEGER;
-- A problem the review or the CI found, sent back to the Ticket whose landed
-- changes it concerns. It is open until that Ticket is done again.
-- attributed is 0 when the files and commits named no Ticket (a person is told).
CREATE TABLE request_group_fixes (
  id INTEGER PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES request_groups(id),
  ticket_id TEXT NOT NULL REFERENCES work_tickets(id),
  source TEXT NOT NULL CHECK (source IN ('review', 'ci')),
  head TEXT NOT NULL,
  why TEXT NOT NULL,
  attributed INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  landed_at INTEGER
) STRICT;
CREATE INDEX request_group_fixes_group ON request_group_fixes(group_id, landed_at);
