/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- Issue batches: one poll of a repository hands in everything new together.
-- A batch holds the Requests that poll made (an issue handed in again is
-- already a Request and joins no batch). `grouping` is the setting at the
-- time: with it on, the items are `unsorted` and wait for the grouper; with
-- it off they are `ordinary` Requests.
CREATE TABLE intake_batches (
  id TEXT PRIMARY KEY,
  binding TEXT NOT NULL,
  grouping INTEGER NOT NULL CHECK (grouping IN (0, 1)),
  created_at INTEGER NOT NULL,
  created_by TEXT
) STRICT;
CREATE TABLE intake_batch_items (
  request_id TEXT PRIMARY KEY REFERENCES work_requests(id),
  batch_id TEXT NOT NULL REFERENCES intake_batches(id),
  issue_number INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('unsorted', 'ordinary')),
  position INTEGER NOT NULL
) STRICT;
CREATE INDEX intake_batch_items_batch ON intake_batch_items(batch_id, position);
