/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The coordinator jobs of the asking project: one per message of the peer that
-- arrived in an open ask thread (the question of the peer's planner). The
-- coordinator (the planner role) answers it into the thread.
-- status: ready, running, done, failed, cancelled (a person answered first, or the ask ended).
CREATE TABLE work_ask_jobs (
  link_id TEXT NOT NULL,
  ask_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  status TEXT NOT NULL,
  fence INTEGER NOT NULL DEFAULT 0,
  agent_id TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (link_id, ask_id, message_id)
);
CREATE INDEX work_ask_jobs_open ON work_ask_jobs(status, created_at);
