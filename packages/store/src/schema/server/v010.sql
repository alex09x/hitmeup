/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The latest limits report of each agent of a machine's catalog (the worker
-- PUTs one per change; no history). The value is the agent's JSON entry.
CREATE TABLE worker_agent_limits (
  worker_id TEXT NOT NULL REFERENCES workers(id),
  agent TEXT NOT NULL,
  limits TEXT NOT NULL,
  reported_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (worker_id, agent)
) STRICT;
