/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- An empty table means the project is active, including after upgrade.
CREATE TABLE project_pause (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  paused_at INTEGER NOT NULL,
  paused_by TEXT NOT NULL
);
