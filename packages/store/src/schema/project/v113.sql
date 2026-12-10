/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The deploy journal: one row per deploy of the project, written by the server
-- when the deploy rule (the setting `deploy_rule`) says one is due.
--   repo, commit_sha: the repository and the commit to deploy.
--   trigger_kind: what made it due (landing, group_release, schedule).
--   state: waiting (due, not claimed), running (a worker holds it), deployed,
--     refused (its CI state was red or unknown at the claim; nothing ran),
--     failed, rolled_back.
--   reason: why it was refused, failed or rolled back.
--   log: the steps and their output, bounded.
--   claimed_by: the worker that claimed it.
--   fix_request_id: the "Fix the deploy" Request a failure opened.
-- At most one deploy of a repository is open (waiting or running).
CREATE TABLE deploys (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('landing','group_release','schedule')),
  state TEXT NOT NULL CHECK (state IN ('waiting','running','deployed','refused','failed','rolled_back')),
  reason TEXT CHECK (reason IS NULL OR length(reason) <= 4000),
  log TEXT NOT NULL DEFAULT '' CHECK (length(log) <= 20000),
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  claimed_by TEXT,
  fix_request_id TEXT REFERENCES work_requests(id)
) STRICT;
CREATE UNIQUE INDEX deploy_open ON deploys(repo) WHERE state IN ('waiting','running');
CREATE INDEX deploy_journal ON deploys(created_at DESC, id DESC);
CREATE INDEX deploy_commit ON deploys(repo, commit_sha);
