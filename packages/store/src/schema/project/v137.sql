/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The release train: the merged groups that wait for one common release, and the release that
-- takes them all. This migration has no Rust counterpart, and it changes no row that exists.
-- release_trains: one row per release.
--   state: releasing (the release Run is wanted or running), waiting_for_person (it failed or its
--     claim expired; a person retries), done.
--   reason, due_at: the rule that made the train due (hours, groups, urgent, asked) and when.
--   version, tag, release_repo, changelog: what the release Run reported (the CHANGELOG section
--     names every Request of every member group); release_url, published_at: the GitHub Release
--     the tag workflow made; run_url, workflow_why: the failed workflow run of the tag.
--   steps (JSON array of {name, detail}), attempts: the steps the Runs reported as done, so a retry
--     does not repeat them, and the number of the current Run (0 before the first claim).
--   started_at: when a Run claimed it (NULL while none holds it); released_at: the success;
--     failed_at, end_note: the failure that waits for a person.
CREATE TABLE release_trains (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('releasing', 'waiting_for_person', 'done')),
  reason TEXT NOT NULL CHECK (reason IN ('hours', 'groups', 'urgent', 'asked')),
  due_at INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1,
  version TEXT,
  tag TEXT,
  release_repo TEXT,
  changelog TEXT,
  release_url TEXT,
  published_at INTEGER,
  run_url TEXT,
  workflow_why TEXT,
  steps TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(steps)),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  started_at INTEGER,
  released_at INTEGER,
  failed_at INTEGER,
  end_note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX release_trains_state ON release_trains(state);
-- request_groups gets three columns:
--   urgent: a person or the lead agent marked the group as a hotfix; the train is due at once.
--   for_train: 1 for a group that ended as merged after this migration and so waits for a train;
--     every group that exists now keeps 0 and never joins one (an old release stays per group).
--   train_id: the train that took the group along; NULL while it waits.
ALTER TABLE request_groups ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0
  CHECK (urgent IN (0, 1));
ALTER TABLE request_groups ADD COLUMN for_train INTEGER NOT NULL DEFAULT 0
  CHECK (for_train IN (0, 1));
ALTER TABLE request_groups ADD COLUMN train_id TEXT REFERENCES release_trains(id);
CREATE INDEX request_groups_train ON request_groups(train_id) WHERE train_id IS NOT NULL;
CREATE INDEX request_groups_waiting ON request_groups(for_train, state) WHERE for_train = 1;
