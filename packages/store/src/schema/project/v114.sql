/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The base branch CI state says who wrote it and keeps the log of the run.
--   source: `github` (the worker's CI watcher; every row made before) or
--     `stand` (the stand's own main check, the setting `main_check`).
--   log: the whole log of the run, bounded (null: none kept).
ALTER TABLE ci_base ADD COLUMN source TEXT NOT NULL DEFAULT 'github'
  CHECK (source IN ('github', 'stand'));
ALTER TABLE ci_base ADD COLUMN log TEXT
  CHECK (log IS NULL OR length(log) <= 100000);
