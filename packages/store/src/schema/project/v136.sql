/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

-- Persist a pending merge until the Queue confirms the branch landed.
CREATE TABLE request_group_consolidations (
  target_id TEXT PRIMARY KEY REFERENCES request_groups(id),
  source_id TEXT NOT NULL UNIQUE REFERENCES request_groups(id),
  started_by TEXT NOT NULL REFERENCES principals(id),
  CHECK (target_id <> source_id)
) STRICT;

ALTER TABLE request_group_journal RENAME TO request_group_journal_old;
CREATE TABLE request_group_journal (
  group_id TEXT NOT NULL REFERENCES request_groups(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('merge_refused', 'group_merged')),
  reason TEXT,
  body TEXT NOT NULL CHECK (json_valid(body)),
  at INTEGER NOT NULL,
  PRIMARY KEY (group_id, seq)
) STRICT;
INSERT INTO request_group_journal SELECT * FROM request_group_journal_old;
DROP TABLE request_group_journal_old;
