/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The CI state of a repository's base branch, as the worker's CI watcher last
-- reported it: one row per repository binding. `state` is `green` or `red`.
-- While red, first_red_sha is the commit where the red period began and
-- last_green_sha the last commit seen green before it (null when never seen);
-- head_sha, run_url and excerpt are those of the newest failed run (the excerpt
-- is the log of its failed jobs). `request_id` is the one urgent Request
-- "fix main" opened for the red period: it stays after the period ends, and a
-- new red period replaces it. changed_at is when the state last changed.
-- A Request carries a priority (`urgent`, `normal`, `low`); the Requests made
-- before are `normal`.
CREATE TABLE ci_base (
  repo TEXT PRIMARY KEY,
  branch TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('green', 'red')),
  head_sha TEXT NOT NULL,
  first_red_sha TEXT,
  last_green_sha TEXT,
  run_url TEXT,
  excerpt TEXT,
  request_id TEXT REFERENCES work_requests(id),
  changed_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
ALTER TABLE work_requests ADD COLUMN priority TEXT NOT NULL DEFAULT 'normal'
  CHECK (priority IN ('urgent', 'normal', 'low'));
