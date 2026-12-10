/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- Groups of Requests: the grouper (or a person) decides which Requests are
-- done together. A group has a code (`g1`), a state, the reason of the
-- decision that formed it, and its Requests in order, each with the reason it
-- is there. A Request is in at most one group (the primary key of the items).
-- `proposed` waits for a person when the project requires approval; the
-- other states are those of a group that is in work. `decision_id` names the
-- decision that made it (one decision makes one or more groups); `batch_id`
-- the poll whose issues it holds, when known.
CREATE TABLE request_groups (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  state TEXT NOT NULL CHECK (state IN ('proposed', 'approved', 'working', 'group_review',
    'full_test', 'merging', 'releasing', 'done', 'waiting_for_person')),
  reason TEXT NOT NULL,
  decision_id TEXT NOT NULL,
  batch_id TEXT REFERENCES intake_batches(id),
  rev INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  approved_at INTEGER,
  approved_by TEXT
) STRICT;
CREATE TABLE request_group_items (
  request_id TEXT PRIMARY KEY REFERENCES work_requests(id),
  group_id TEXT NOT NULL REFERENCES request_groups(id),
  position INTEGER NOT NULL,
  reason TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  added_by TEXT NOT NULL
) STRICT;
CREATE INDEX request_group_items_group ON request_group_items(group_id, position);
