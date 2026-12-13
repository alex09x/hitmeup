/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

-- A group's journal also records a person's resume and a release by a fresh measurement.
ALTER TABLE request_group_journal RENAME TO request_group_journal_old;
CREATE TABLE request_group_journal (
  group_id TEXT NOT NULL REFERENCES request_groups(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('merge_refused', 'group_merged', 'group_resumed',
                                     'group_released')),
  reason TEXT,
  body TEXT NOT NULL CHECK (json_valid(body)),
  at INTEGER NOT NULL,
  PRIMARY KEY (group_id, seq)
) STRICT;
INSERT INTO request_group_journal SELECT * FROM request_group_journal_old;
DROP TABLE request_group_journal_old;
